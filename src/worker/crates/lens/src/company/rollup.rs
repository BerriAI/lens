use super::{analysis::lead, policy};
use crate::{Error, State};
use chrono::{Days, NaiveDate, Utc};
use litellm_storage_clickhouse::{
    Parameter, execute_parameterized_statement,
    state::{Change, ClickHouseState, Snapshot},
};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc, time::Duration};

const COVERAGE: &str = "company/usage-days";
const LEASE: &str = "company/usage-worker";
const ROLL_TIMEOUT: Duration = Duration::from_secs(120);
const RECENT_DAYS: u64 = 2;
const LAYOUT: &str = "2:";
const FULL_SCAN_EVERY: u32 = 10;
const DIRECT_RESPONSES: u64 = 250_000;
const MAX_REST: Duration = Duration::from_secs(30);
const PRIORITY_DAYS: [u64; 3] = [7, 30, 90];

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
struct DayState {
    fingerprint: String,
    as_of: i64,
    data_at: i64,
    repeats_at: i64,
}

#[derive(Debug, Default, Deserialize, Serialize)]
pub(super) struct Coverage {
    first: Option<NaiveDate>,
    days: BTreeMap<NaiveDate, DayState>,
    #[serde(default)]
    volume: BTreeMap<NaiveDate, u64>,
    #[serde(default)]
    scanned: bool,
}

#[derive(Debug, PartialEq, Serialize)]
pub(super) struct Preparation {
    processed: usize,
    total: usize,
}

impl Coverage {
    fn backfilling(&self, today: NaiveDate) -> bool {
        self.first.is_none_or(|first| {
            first
                .iter_days()
                .take_while(|day| *day <= today)
                .any(|day| !self.days.contains_key(&day))
        })
    }

    pub(super) fn pending(&self, start: NaiveDate, end: NaiveDate, stored: u64) -> bool {
        let responses = if self.scanned {
            self.volume
                .range(start..=end)
                .map(|(_, count)| count)
                .sum::<u64>()
        } else {
            stored
        };
        start <= end && self.as_of(start, end, true).is_none() && responses > DIRECT_RESPONSES
    }

    pub(super) fn scanned(&self) -> bool {
        self.scanned
    }

    pub(super) fn preparation(&self, start: NaiveDate, end: NaiveDate) -> Option<Preparation> {
        let first = start.max(self.first?);
        if first > end {
            return None;
        }
        Some(Preparation {
            processed: self.days.range(first..=end).count(),
            total: (end - first).num_days() as usize + 1,
        })
    }

    pub(super) fn as_of(
        &self,
        start: NaiveDate,
        end: NaiveDate,
        session_counts: bool,
    ) -> Option<i64> {
        let first = self.first?;
        let mut latest = 0;
        let mut as_of = None;
        for day in start.max(first).iter_days().take_while(|day| *day <= end) {
            let state = self.days.get(&day)?;
            if !state.fingerprint.starts_with(LAYOUT) {
                return None;
            }
            latest = latest.max(state.data_at);
            if session_counts && state.repeats_at < latest {
                return None;
            }
            as_of = Some(as_of.map_or(state.as_of, |seen: i64| seen.min(state.as_of)));
        }
        as_of
    }
}

pub(super) async fn coverage(store: &ClickHouseState) -> Result<(Snapshot, Coverage), Error> {
    let snapshot = store.read(COVERAGE).await?;
    let coverage =
        serde_json::from_value::<Option<Coverage>>(snapshot.value.clone())?.unwrap_or_default();
    Ok((snapshot, coverage))
}

#[derive(Debug, PartialEq)]
enum Step {
    Data(NaiveDate),
    Repeats(NaiveDate),
}

fn next_step(
    coverage: &Coverage,
    prints: &BTreeMap<NaiveDate, String>,
    today: NaiveDate,
    due_before: i64,
) -> Option<Step> {
    let starts = PRIORITY_DAYS
        .iter()
        .filter_map(|days| today.checked_sub_days(Days::new(*days)))
        .chain([NaiveDate::MIN]);
    for start in starts {
        let dirty = prints.range(start..).find(|(day, print)| {
            coverage.days.get(day).is_none_or(|state| {
                state.fingerprint != **print
                    && (state.data_at <= due_before || !state.fingerprint.starts_with(LAYOUT))
            })
        });
        if let Some((day, _)) = dirty {
            return Some(Step::Data(*day));
        }
        let mut latest = 0;
        for (day, state) in coverage.days.range(start..) {
            latest = latest.max(state.data_at);
            if state.repeats_at < latest {
                return Some(Step::Repeats(*day));
            }
        }
    }
    None
}

#[derive(Deserialize)]
struct Activity {
    day: NaiveDate,
    responses: u64,
    spans: u64,
    received: u64,
}

fn fingerprints(
    activity: &[Activity],
    from: NaiveDate,
    today: NaiveDate,
) -> BTreeMap<NaiveDate, (String, bool)> {
    let seen: BTreeMap<_, _> = activity.iter().map(|row| (row.day, row)).collect();
    from.iter_days()
        .take_while(|day| *day <= today)
        .map(|day| {
            let near = |offset: i64| {
                seen.get(&(day + chrono::Duration::days(offset)))
                    .map_or((0, 0, 0), |row| (row.responses, row.spans, row.received))
            };
            let (before, same, after) = (near(-1), near(0), near(1));
            let received = before.2.max(same.2).max(after.2);
            (
                day,
                (
                    format!(
                        "{LAYOUT}{}:{}:{}:{}:{received}",
                        same.0, before.1, same.1, after.1
                    ),
                    same.0 > 0,
                ),
            )
        })
        .collect()
}

fn relaid(state: &DayState, fingerprint: &str) -> bool {
    !state.fingerprint.starts_with(LAYOUT)
        && fingerprint.strip_prefix(LAYOUT) == Some(state.fingerprint.as_str())
        && state.repeats_at >= state.data_at
}

fn bucket_count(sessions: u64, bucket_sessions: u64) -> u64 {
    sessions.div_ceil(bucket_sessions.max(1)).max(1)
}

#[derive(Clone)]
pub struct UsageWorker {
    pub state: Arc<State>,
    pub store: ClickHouseState,
    pub refresh: Duration,
    pub owner: String,
    pub bucket_sessions: u64,
}

#[derive(Default)]
struct Progress {
    lease: Option<Snapshot>,
    scans: u32,
    failures: u32,
}

impl UsageWorker {
    pub async fn serve(self) {
        let mut progress = Progress::default();
        loop {
            let delay = match self.advance(&mut progress).await {
                Ok(Some(spent)) => {
                    progress.failures = 0;
                    spent.clamp(Duration::from_millis(100), MAX_REST)
                }
                Ok(None) => Duration::from_secs(60),
                Err(Error::StateStorage(litellm_storage_clickhouse::Error::StateConflict)) => {
                    Duration::from_secs(60)
                }
                Err(_) => {
                    progress.failures = progress.failures.saturating_add(1);
                    tracing::warn!("Company usage rollup will retry");
                    Duration::from_secs(60)
                }
            };
            tokio::time::sleep(delay).await;
        }
    }

    pub async fn settle(&self) -> Result<(), Error> {
        let mut progress = Progress::default();
        while self.advance(&mut progress).await?.is_some() {}
        Ok(())
    }

    async fn advance(&self, progress: &mut Progress) -> Result<Option<Duration>, Error> {
        if !policy(&self.store).await?.mode.company() {
            return Ok(None);
        }
        let started = std::time::Instant::now();
        let Some(lease) = lead(&self.store, LEASE, &self.owner, progress.lease.take()).await?
        else {
            return Ok(None);
        };
        progress.lease = Some(lease);
        let (mut snapshot, mut coverage) = coverage(&self.store).await?;
        let today = Utc::now().date_naive();
        let full = progress.scans.is_multiple_of(FULL_SCAN_EVERY)
            || coverage.backfilling(today)
            || coverage
                .days
                .values()
                .any(|state| !state.fingerprint.starts_with(LAYOUT));
        progress.scans = progress.scans.wrapping_add(1);
        let recent = today - Days::new(RECENT_DAYS);
        let since = if full {
            NaiveDate::default()
        } else {
            recent - Days::new(1)
        };
        let params = BTreeMap::from([("since".into(), Parameter::Text(since.to_string()))]);
        let activity = super::analysis::rows::<Activity>(
            &self.state,
            include_str!("roll_activity.sql"),
            &params,
        )
        .await?;
        if full {
            coverage.first = activity.first().map(|row| row.day);
            coverage.volume = activity
                .iter()
                .map(|row| (row.day, row.responses))
                .collect();
            if let Some(first) = coverage.first {
                coverage.days.retain(|day, _| *day >= first);
            }
            coverage.scanned = true;
            snapshot = self.checkpoint(snapshot, &coverage).await?;
        }
        let Some(first) = coverage.first else {
            return Ok(None);
        };
        let from = if full { first } else { recent.max(first) };
        let found = fingerprints(&activity, from, today);
        let prints = found
            .iter()
            .map(|(day, (print, _))| (*day, print.clone()))
            .collect();
        let Some(step) = next_step(
            &coverage,
            &prints,
            today,
            Utc::now().timestamp_millis() - self.refresh.as_millis() as i64,
        ) else {
            return Ok(None);
        };
        let repeats = match step {
            Step::Data(day) => {
                let (fingerprint, active) = found.get(&day).cloned().unwrap_or_default();
                let as_of = Utc::now().timestamp_millis();
                let previous = coverage.days.get(&day).cloned();
                if active || previous.is_some() {
                    self.roll_data(&mut progress.lease, day).await?;
                }
                let relaid = previous.filter(|state| relaid(state, &fingerprint));
                let settled = relaid.is_some();
                coverage.days.insert(
                    day,
                    relaid.map_or_else(
                        || DayState {
                            fingerprint: fingerprint.clone(),
                            as_of,
                            data_at: Utc::now().timestamp_millis(),
                            repeats_at: 0,
                        },
                        |state| DayState {
                            fingerprint: fingerprint.clone(),
                            ..state
                        },
                    ),
                );
                snapshot = self.checkpoint(snapshot, &coverage).await?;
                (!settled).then_some(day)
            }
            Step::Repeats(day) => Some(day),
        };
        if let Some(day) = repeats {
            let bucket_sessions = self.bucket_sessions >> progress.failures.min(8);
            self.roll_repeats(&mut progress.lease, day, bucket_sessions)
                .await?;
            if let Some(state) = coverage.days.get_mut(&day) {
                state.repeats_at = Utc::now().timestamp_millis();
            }
        }
        self.store
            .commit(vec![Change {
                previous: snapshot,
                value: serde_json::to_value(&coverage)?,
            }])
            .await?;
        Ok(Some(started.elapsed()))
    }

    async fn checkpoint(&self, previous: Snapshot, coverage: &Coverage) -> Result<Snapshot, Error> {
        let value = serde_json::to_value(coverage)?;
        if previous.value == value {
            return Ok(previous);
        }
        self.store
            .commit(vec![Change {
                previous,
                value: value.clone(),
            }])
            .await?;
        let saved = self.store.read(COVERAGE).await?;
        if saved.value != value {
            return Err(litellm_storage_clickhouse::Error::StateConflict.into());
        }
        Ok(saved)
    }

    async fn write(
        &self,
        lease: &mut Option<Snapshot>,
        sql: &str,
        day: Option<NaiveDate>,
    ) -> Result<(), Error> {
        let params: Vec<_> = day
            .map(|day| ("day", Parameter::Text(day.to_string())))
            .into_iter()
            .collect();
        self.run(lease, sql, &params).await
    }

    async fn run(
        &self,
        lease: &mut Option<Snapshot>,
        sql: &str,
        params: &[(&str, Parameter)],
    ) -> Result<(), Error> {
        *lease = lead(&self.store, LEASE, &self.owner, lease.take()).await?;
        if lease.is_none() {
            return Err(litellm_storage_clickhouse::Error::StateConflict.into());
        }
        let storage = self.state.storage.config.storage();
        let sql = sql.replace("{db}", &format!("`{}`", storage.database()));
        Ok(execute_parameterized_statement(
            &self.state.storage.client,
            &storage.writer().for_backfill(ROLL_TIMEOUT),
            &sql,
            params,
            ROLL_TIMEOUT,
        )
        .await?)
    }

    async fn publish(
        &self,
        lease: &mut Option<Snapshot>,
        day: NaiveDate,
        derived: u8,
    ) -> Result<(), Error> {
        self.write(lease, &format!(
                "ALTER TABLE {{db}}.lens_company_usage REPLACE PARTITION ('{day}',{derived}) FROM {{db}}.lens_company_usage_stage"
            ),
            None,
        )
        .await
    }

    async fn roll_data(&self, lease: &mut Option<Snapshot>, day: NaiveDate) -> Result<(), Error> {
        self.write(lease, "TRUNCATE TABLE {db}.lens_company_usage_rows", None)
            .await?;
        self.write(lease, include_str!("roll_rows.sql"), Some(day))
            .await?;
        self.write(lease, "TRUNCATE TABLE {db}.lens_company_usage_stage", None)
            .await?;
        self.write(lease, include_str!("roll_usage.sql"), Some(day))
            .await?;
        self.write(lease, include_str!("roll_sessions.sql"), Some(day))
            .await?;
        self.write(lease, include_str!("roll_session_counts.sql"), Some(day))
            .await?;
        self.publish(lease, day, 0).await?;
        self.write(lease, "TRUNCATE TABLE {db}.lens_company_usage_rows", None)
            .await
    }

    async fn roll_repeats(
        &self,
        lease: &mut Option<Snapshot>,
        day: NaiveDate,
        bucket_sessions: u64,
    ) -> Result<(), Error> {
        #[derive(Deserialize)]
        struct SessionRange {
            view: u8,
            first: (String, String),
            last: (String, String),
            sessions: u64,
        }
        let target = bucket_sessions.max(1);
        let params = BTreeMap::from([
            ("day".into(), Parameter::Text(day.to_string())),
            ("target".into(), Parameter::Unsigned(target)),
        ]);
        let ranges = super::analysis::rows::<SessionRange>(
            &self.state,
            include_str!("roll_ranges.sql"),
            &params,
        )
        .await?;
        self.write(lease, "TRUNCATE TABLE {db}.lens_company_usage_stage", None)
            .await?;
        self.write(lease, "INSERT INTO {db}.lens_company_usage_stage (Day, Derived, Kind) VALUES (toDate({day:String}),1,'rolled')",
            Some(day),
        )
        .await?;
        for range in ranges {
            let buckets = bucket_count(range.sessions, target);
            for bucket in 0..buckets {
                self.run(
                    lease,
                    include_str!("roll_repeats.sql"),
                    &[
                        ("day", Parameter::Text(day.to_string())),
                        ("view", Parameter::Unsigned(range.view.into())),
                        ("first_team", Parameter::Text(range.first.0.clone())),
                        ("first_user", Parameter::Text(range.first.1.clone())),
                        ("last_team", Parameter::Text(range.last.0.clone())),
                        ("last_user", Parameter::Text(range.last.1.clone())),
                        ("buckets", Parameter::Unsigned(buckets)),
                        ("bucket", Parameter::Unsigned(bucket)),
                    ],
                )
                .await?;
            }
        }
        self.publish(lease, day, 1).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::{fixture, rstest};

    fn day(offset: u64) -> NaiveDate {
        NaiveDate::from_ymd_opt(2026, 3, 1).unwrap() + Days::new(offset)
    }
    fn rolled(fingerprint: &str, data_at: i64, repeats_at: i64) -> DayState {
        DayState {
            fingerprint: format!("{LAYOUT}{fingerprint}"),
            as_of: data_at,
            data_at,
            repeats_at,
        }
    }
    #[fixture]
    fn covered() -> Coverage {
        Coverage {
            first: Some(day(0)),
            days: BTreeMap::from([
                (day(0), rolled("a", 10, 11)),
                (day(1), rolled("a", 20, 21)),
                (day(2), rolled("a", 30, 31)),
            ]),
            volume: BTreeMap::from([(day(3), DIRECT_RESPONSES), (day(4), 1)]),
            scanned: true,
        }
    }

    #[rstest]
    #[case::rolled_window(0, 2, false)]
    #[case::small_unrolled_window(2, 3, false)]
    #[case::large_unrolled_window(2, 4, true)]
    fn only_a_large_window_waits_for_the_rollup(
        covered: Coverage,
        #[case] start: u64,
        #[case] end: u64,
        #[case] expected: bool,
    ) {
        assert_eq!(covered.pending(day(start), day(end), 0), expected);
    }

    #[rstest]
    #[case::before_first_response(0, 0, None)]
    #[case::requested_window(2, 4, Some(Preparation { processed: 1, total: 3 }))]
    #[case::from_first_response(0, 3, Some(Preparation { processed: 2, total: 3 }))]
    fn preparation_counts_saved_days_inside_the_available_window(
        mut covered: Coverage,
        #[case] start: u64,
        #[case] end: u64,
        #[case] expected: Option<Preparation>,
    ) {
        covered.first = Some(day(1));
        assert_eq!(covered.preparation(day(start), day(end)), expected);
    }

    #[rstest]
    #[case::empty_day(0, 250_000, 1)]
    #[case::one_full_bucket(250_000, 250_000, 1)]
    #[case::high_cardinality_day(2_000_001, 250_000, 9)]
    #[case::after_repeated_failures(2_000_000, 976, 2050)]
    fn repeats_are_rolled_in_bounded_session_buckets(
        #[case] sessions: u64,
        #[case] bucket_sessions: u64,
        #[case] expected: u64,
    ) {
        assert_eq!(bucket_count(sessions, bucket_sessions), expected);
    }

    #[rstest]
    #[case::few_stored_responses(DIRECT_RESPONSES, false)]
    #[case::many_stored_responses(DIRECT_RESPONSES + 1, true)]
    fn a_window_waits_before_the_first_scan_only_when_storage_is_large(
        #[case] stored: u64,
        #[case] expected: bool,
    ) {
        assert_eq!(
            Coverage::default().pending(day(0), day(6), stored),
            expected
        );
    }

    #[rstest]
    #[case::every_day_rolled(2, false)]
    #[case::a_new_day_started(3, true)]
    fn history_is_rescanned_until_every_day_is_rolled(
        covered: Coverage,
        #[case] today: u64,
        #[case] expected: bool,
    ) {
        assert_eq!(covered.backfilling(day(today)), expected);
    }

    #[rstest]
    #[case::whole_range(0, 2, Some(10))]
    #[case::single_day(2, 2, Some(30))]
    #[case::starts_before_first_activity(0, 1, Some(10))]
    #[case::ends_after_last_rolled_day(1, 3, None)]
    fn a_window_is_exact_only_when_every_day_is_rolled(
        covered: Coverage,
        #[case] start: u64,
        #[case] end: u64,
        #[case] expected: Option<i64>,
    ) {
        assert_eq!(covered.as_of(day(start), day(end), true), expected);
    }

    #[rstest]
    #[case::later_day_counted_before_reroll(0, 2, None)]
    #[case::window_after_the_rerolled_day(1, 2, Some(20))]
    fn rerolling_a_day_holds_back_windows_whose_later_days_have_stale_session_repeats(
        mut covered: Coverage,
        #[case] start: u64,
        #[case] end: u64,
        #[case] expected: Option<i64>,
    ) {
        covered.days.insert(day(0), rolled("b", 40, 41));
        assert_eq!(covered.as_of(day(start), day(end), true), expected);
    }

    #[rstest]
    #[case::window_with_the_older_layout(0, 2, None)]
    #[case::window_after_the_older_layout(1, 2, Some(20))]
    fn a_day_rolled_in_an_older_layout_is_not_exact_until_it_is_rolled_again(
        mut covered: Coverage,
        #[case] start: u64,
        #[case] end: u64,
        #[case] expected: Option<i64>,
    ) {
        covered.days.get_mut(&day(0)).unwrap().fingerprint = "a".into();
        assert_eq!(covered.as_of(day(start), day(end), true), expected);
    }

    #[rstest]
    #[case::same_data_in_the_older_layout("a", 5, 6, true)]
    #[case::data_changed_since_the_older_layout("b", 5, 6, false)]
    #[case::session_repeats_still_pending("a", 5, 0, false)]
    fn only_an_unchanged_settled_day_keeps_its_session_repeats_across_a_layout_change(
        #[case] stored: &str,
        #[case] data_at: i64,
        #[case] repeats_at: i64,
        #[case] expected: bool,
    ) {
        let state = DayState {
            fingerprint: stored.into(),
            ..rolled("", data_at, repeats_at)
        };
        assert_eq!(relaid(&state, &format!("{LAYOUT}a")), expected);
    }

    #[rstest]
    fn nothing_is_exact_before_the_first_scan() {
        assert_eq!(Coverage::default().as_of(day(0), day(1), true), None);
    }

    fn prints(days: &[(u64, &str)]) -> BTreeMap<NaiveDate, String> {
        days.iter()
            .map(|(offset, print)| (day(*offset), format!("{LAYOUT}{print}")))
            .collect()
    }

    #[rstest]
    #[case::recent_week_first(&[(0, "x"), (95, "x"), (99, "x")], 100, Some(Step::Data(day(95))))]
    #[case::oldest_day_of_a_block_first(&[(96, "x"), (98, "x")], 100, Some(Step::Data(day(96))))]
    #[case::older_history_last(&[(0, "x"), (40, "x")], 100, Some(Step::Data(day(40))))]
    #[case::clean(&[], 100, None)]
    fn unrolled_days_are_taken_by_recency_block_then_oldest_first(
        #[case] dirty: &[(u64, &str)],
        #[case] today: u64,
        #[case] expected: Option<Step>,
    ) {
        let coverage = Coverage {
            first: Some(day(0)),
            days: BTreeMap::new(),
            volume: BTreeMap::new(),
            scanned: false,
        };
        assert_eq!(
            next_step(&coverage, &prints(dirty), day(today), 1_000_000),
            expected
        );
    }

    #[rstest]
    #[case::changed_and_due(30, Some(Step::Data(day(2))))]
    #[case::changed_but_just_rolled(29, None)]
    fn a_changed_day_is_rerolled_at_most_once_per_refresh_interval(
        covered: Coverage,
        #[case] due_before: i64,
        #[case] expected: Option<Step>,
    ) {
        let found = prints(&[(0, "a"), (1, "a"), (2, "b")]);
        assert_eq!(next_step(&covered, &found, day(2), due_before), expected);
    }

    #[rstest]
    fn a_day_rolled_in_an_older_layout_is_rerolled_without_waiting_for_the_refresh_interval(
        mut covered: Coverage,
    ) {
        if let Some(state) = covered.days.get_mut(&day(1)) {
            state.fingerprint = "a".into();
        }
        let found = prints(&[(0, "a"), (1, "a"), (2, "a")]);
        assert_eq!(
            next_step(&covered, &found, day(2), 0),
            Some(Step::Data(day(1)))
        );
    }

    #[rstest]
    fn session_repeats_are_refreshed_for_days_after_a_rerolled_day(mut covered: Coverage) {
        covered.days.insert(day(0), rolled("a", 40, 41));
        let found = prints(&[(0, "a"), (1, "a"), (2, "a")]);
        assert_eq!(
            next_step(&covered, &found, day(2), 1_000_000),
            Some(Step::Repeats(day(1)))
        );
    }

    #[rstest]
    #[case::own_responses(Activity { day: day(5), responses: 3, spans: 0, received: 9 })]
    #[case::spans_the_next_day(Activity { day: day(6), responses: 0, spans: 2, received: 9 })]
    #[case::spans_the_day_before(Activity { day: day(4), responses: 0, spans: 2, received: 9 })]
    fn a_day_fingerprint_changes_with_its_responses_and_nearby_spans(#[case] arrival: Activity) {
        let before = fingerprints(&[], day(5), day(5));
        let after = fingerprints(&[arrival], day(5), day(5));
        assert_ne!(before[&day(5)].0, after[&day(5)].0);
    }
}
