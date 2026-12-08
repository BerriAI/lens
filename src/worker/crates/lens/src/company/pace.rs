use lens_inference::{Allowance, Headroom};
use std::{
    collections::VecDeque,
    time::{Duration, Instant},
};

const MINUTE: Duration = Duration::from_secs(60);
const RESERVE: f64 = 0.5;
const DRAINED: f64 = 0.1;
const UNMEASURED_PARALLEL: usize = 8;
const MEASURED_PARALLEL: usize = 64;
const TOP_PER_MINUTE: f64 = 1800.0;
const MATERIAL_PER_MINUTE: f64 = 30.0;
const PROBE: Duration = Duration::from_secs(10);
const SETTLE: Duration = Duration::from_secs(4);
const BURST: Duration = Duration::from_secs(1);

#[derive(Debug, PartialEq)]
pub(super) enum Turn {
    Send,
    Busy,
    Wait(Duration),
}

pub(super) struct Pace {
    parallel: usize,
    sent: VecDeque<(Instant, f64)>,
    answered: bool,
    budget: Option<f64>,
    ceiling: Option<f64>,
    adjusted: Option<Instant>,
    drained: bool,
    next: Option<Instant>,
}

impl Default for Pace {
    fn default() -> Self {
        Self {
            parallel: 1,
            sent: VecDeque::new(),
            answered: false,
            budget: None,
            ceiling: None,
            adjusted: None,
            drained: false,
            next: None,
        }
    }
}

fn spare(allowance: Allowance, own: f64, cost: f64) -> f64 {
    let limit = allowance.limit as f64;
    let surplus = allowance.remaining as f64 - RESERVE * limit;
    (own + surplus / cost).clamp(0.0, (1.0 - RESERVE) * limit / cost)
}

impl Pace {
    fn recent(&mut self, now: Instant) -> (f64, f64) {
        while self
            .sent
            .front()
            .is_some_and(|(at, _)| now.saturating_duration_since(*at) >= MINUTE)
        {
            self.sent.pop_front();
        }
        (
            self.sent.len() as f64,
            self.sent.iter().map(|(_, tokens)| tokens).sum(),
        )
    }

    fn gap(&self) -> Duration {
        let per_minute = [self.budget, self.ceiling]
            .into_iter()
            .flatten()
            .fold(TOP_PER_MINUTE, f64::min);
        let probe = if self.drained { MINUTE } else { PROBE };
        if per_minute * probe.as_secs_f64() <= MINUTE.as_secs_f64() {
            probe
        } else {
            MINUTE.div_f64(per_minute)
        }
    }

    fn respace(&mut self) {
        if let Some((last, _)) = self.sent.back() {
            let spaced = *last + self.gap();
            self.next = Some(self.next.map_or(spaced, |next| next.max(spaced)));
        }
    }

    pub(super) fn bound(&mut self, ceiling: Option<f64>) {
        self.ceiling = ceiling;
        self.respace();
    }

    pub(super) fn parallel(&self) -> usize {
        self.parallel.min(if self.budget.is_some() {
            MEASURED_PARALLEL
        } else {
            UNMEASURED_PARALLEL
        })
    }

    pub(super) fn turn(&self, now: Instant, in_flight: usize) -> Turn {
        if in_flight >= self.parallel() {
            return Turn::Busy;
        }
        match self.next {
            Some(next) if next > now => Turn::Wait(next - now),
            _ => Turn::Send,
        }
    }

    pub(super) fn sent(&mut self, now: Instant, tokens: f64) {
        self.sent.push_back((now, tokens));
        let earliest = now.checked_sub(BURST).unwrap_or(now);
        self.next = Some(self.next.map_or(now, |next| next.max(earliest)) + self.gap());
    }

    fn unmeasured(&mut self) {
        self.budget = None;
        self.adjusted = None;
        self.drained = false;
    }

    pub(super) fn answered(&mut self, now: Instant, headroom: Option<Headroom>) {
        self.parallel = (self.parallel + 1).min(MEASURED_PARALLEL);
        self.answered = true;
        let Some(headroom) = headroom else {
            self.unmeasured();
            return;
        };
        let (own, tokens) = self.recent(now);
        let target = [
            headroom
                .requests
                .map(|allowance| spare(allowance, own, 1.0)),
            headroom
                .tokens
                .filter(|_| tokens > 0.0)
                .map(|allowance| spare(allowance, own, tokens / own)),
        ]
        .into_iter()
        .flatten()
        .reduce(f64::min);
        let Some(target) = target else {
            return;
        };
        self.drained = [headroom.requests, headroom.tokens]
            .into_iter()
            .flatten()
            .any(|allowance| (allowance.remaining as f64) < DRAINED * allowance.limit as f64);
        let elapsed = self
            .adjusted
            .map_or(SETTLE, |at| now.saturating_duration_since(at));
        self.adjusted = Some(now);
        self.budget = Some(match self.budget {
            Some(budget) if target > budget => {
                budget + (target - budget) * (elapsed.as_secs_f64() / SETTLE.as_secs_f64()).min(1.0)
            }
            _ => target,
        });
        self.respace();
    }

    pub(super) fn rest(&mut self) {
        self.parallel = 1;
    }

    pub(super) fn limited(&mut self, now: Instant, repeated: bool) -> Option<f64> {
        self.parallel = 1;
        self.unmeasured();
        if !std::mem::take(&mut self.answered) {
            return None;
        }
        let own = self.recent(now).0;
        let observed = (repeated || own >= MATERIAL_PER_MINUTE).then_some(own);
        [observed, self.ceiling]
            .into_iter()
            .flatten()
            .reduce(f64::min)
            .map(|rate| (rate * RESERVE).max(MINUTE.as_secs_f64() / PROBE.as_secs_f64()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    fn quota(limit: u64, remaining: u64) -> Option<Headroom> {
        Some(Headroom {
            requests: Some(Allowance { limit, remaining }),
            tokens: None,
        })
    }

    fn steady(pace: &mut Pace, start: Instant, seconds: u64, production: f64, limit: u64) -> f64 {
        let mut sends = VecDeque::new();
        let mut now = start;
        let end = start + Duration::from_secs(seconds);
        let mut last = 0;
        while now < end {
            while sends
                .front()
                .is_some_and(|at: &Instant| now.duration_since(*at) >= MINUTE)
            {
                sends.pop_front();
            }
            if pace.turn(now, 0) == Turn::Send {
                pace.sent(now, 0.0);
                sends.push_back(now);
                let used = production + sends.len() as f64;
                assert!(used <= limit as f64, "the shared quota was exhausted");
                pace.answered(now, quota(limit, limit - used as u64));
            }
            last = sends.len();
            now += Duration::from_millis(10);
        }
        last as f64
    }

    #[rstest]
    #[case::idle_production(0.0, 750.0)]
    #[case::busy_production(450.0, 300.0)]
    #[case::production_past_the_reserve(900.0, 6.0)]
    fn sends_only_the_quota_left_above_the_reserve(#[case] production: f64, #[case] expected: f64) {
        let mut pace = Pace::default();
        let per_minute = steady(&mut pace, Instant::now(), 180, production, 1500);
        assert!(
            (per_minute - expected).abs() <= expected * 0.05 + 2.0,
            "{per_minute} per minute"
        );
    }

    #[rstest]
    fn yields_within_a_minute_when_production_grows() {
        let mut pace = Pace::default();
        let start = Instant::now();
        steady(&mut pace, start, 120, 150.0, 1500);
        let after = steady(
            &mut pace,
            start + Duration::from_secs(120),
            120,
            700.0,
            1500,
        );
        assert!(after <= 60.0, "{after} per minute");
    }

    #[rstest]
    fn token_quota_binds_when_it_is_the_scarcer_one() {
        let mut pace = Pace::default();
        let mut now = Instant::now();
        for _ in 0..600 {
            if pace.turn(now, 0) == Turn::Send {
                pace.sent(now, 4000.0);
                pace.answered(
                    now,
                    Some(Headroom {
                        requests: Some(Allowance {
                            limit: 1500,
                            remaining: 1500,
                        }),
                        tokens: Some(Allowance {
                            limit: 1_000_000,
                            remaining: 1_000_000,
                        }),
                    }),
                );
            }
            now += Duration::from_millis(100);
        }
        assert_eq!(pace.budget, Some(125.0));
    }

    #[rstest]
    #[case::unmeasured(None, 8)]
    #[case::measured(quota(30_000, 30_000), 64)]
    fn concurrency_grows_by_one_per_answer_up_to_what_the_quota_evidence_allows(
        #[case] headroom: Option<Headroom>,
        #[case] ceiling: usize,
    ) {
        let mut pace = Pace::default();
        let now = Instant::now();
        assert_eq!(pace.turn(now, 0), Turn::Send);
        assert_eq!(pace.turn(now, 1), Turn::Busy);
        for _ in 0..100 {
            pace.answered(now, headroom);
        }
        assert_eq!(pace.turn(now, ceiling - 1), Turn::Send);
        assert_eq!(pace.turn(now, ceiling), Turn::Busy);
    }

    #[rstest]
    fn a_rate_limit_halves_the_observed_rate_and_restarts_slowly() {
        let mut pace = Pace::default();
        let start = Instant::now();
        for n in 0..40 {
            let now = start + Duration::from_secs(n);
            pace.sent(now, 0.0);
            pace.answered(now, None);
        }
        let now = start + Duration::from_secs(40);
        let ceiling = pace.limited(now, false);
        assert_eq!(ceiling, Some(20.0));
        assert_eq!(pace.turn(now, 1), Turn::Busy);
        pace.bound(ceiling);
        assert_eq!(
            pace.turn(now, 0),
            Turn::Wait(Duration::from_secs(2)),
            "the last request left a second ago and 20 per minute spaces them three seconds apart"
        );
        let resumed = now + Duration::from_secs(2);
        pace.sent(resumed, 0.0);
        assert_eq!(pace.turn(resumed, 0), Turn::Wait(Duration::from_secs(3)));
    }

    #[rstest]
    #[case::a_few_requests_teach_nothing(3, None, false, None)]
    #[case::a_few_requests_under_a_ceiling_halve_it(3, Some(40.0), false, Some(20.0))]
    #[case::a_ceiling_never_drops_below_the_probe_rate(3, Some(8.0), false, Some(6.0))]
    #[case::a_material_rate_replaces_the_ceiling(50, Some(400.0), false, Some(25.0))]
    #[case::a_material_rate_above_the_ceiling_still_lowers_it(50, Some(40.0), false, Some(20.0))]
    #[case::a_second_rate_limit_teaches_from_a_low_rate(20, None, true, Some(10.0))]
    #[case::a_second_rate_limit_ignores_a_ceiling_far_above_the_rate(
        20,
        Some(4000.0),
        true,
        Some(10.0)
    )]
    fn a_rate_limit_lowers_the_ceiling_only_when_this_worker_mattered(
        #[case] requests: u64,
        #[case] ceiling: Option<f64>,
        #[case] repeated: bool,
        #[case] expected: Option<f64>,
    ) {
        let mut pace = Pace::default();
        pace.bound(ceiling);
        let start = Instant::now();
        for n in 0..requests {
            let now = start + Duration::from_millis(n * 100);
            pace.sent(now, 0.0);
            pace.answered(now, None);
        }
        assert_eq!(
            pace.limited(start + Duration::from_secs(10), repeated),
            expected
        );
    }

    #[rstest]
    fn a_retry_rejected_before_any_answer_teaches_nothing() {
        let mut pace = Pace::default();
        let start = Instant::now();
        for n in 0..40 {
            let now = start + Duration::from_secs(n);
            pace.sent(now, 0.0);
            pace.answered(now, None);
        }
        let limited = start + Duration::from_secs(40);
        assert_eq!(pace.limited(limited, false), Some(20.0));
        pace.bound(Some(20.0));
        let retried = limited + MINUTE;
        pace.sent(retried, 0.0);
        assert_eq!(pace.limited(retried, true), None);
        let recovered = retried + MINUTE;
        pace.sent(recovered, 0.0);
        pace.answered(recovered, None);
        assert_eq!(pace.limited(recovered, true), Some(6.0));
    }

    #[rstest]
    fn after_a_rate_limit_one_request_goes_out_until_its_answer_measures_the_quota_again() {
        let mut pace = Pace::default();
        let start = Instant::now();
        for n in 0..5 {
            let now = start + Duration::from_secs(n);
            pace.sent(now, 0.0);
            pace.answered(now, quota(100, 60));
        }
        assert_eq!(pace.limited(start + Duration::from_secs(5), false), None);
        let resumed = start + Duration::from_secs(35);
        assert_eq!(pace.turn(resumed, 0), Turn::Send);
        pace.sent(resumed, 0.0);
        assert_eq!(pace.turn(resumed, 1), Turn::Busy);
        pace.answered(resumed, quota(100, 50));
        assert_eq!(pace.turn(resumed, 0), Turn::Wait(PROBE));
    }

    #[rstest]
    fn headroom_at_the_reserve_holds_the_very_next_request() {
        let mut pace = Pace::default();
        let now = Instant::now();
        pace.sent(now, 0.0);
        pace.answered(now, quota(100, 50));
        assert_eq!(pace.turn(now, 0), Turn::Wait(PROBE));
        pace.answered(now, quota(100, 5));
        assert_eq!(pace.turn(now, 0), Turn::Wait(MINUTE));
    }

    #[rstest]
    fn a_learned_ceiling_paces_requests_after_quota_headers_stop() {
        let mut pace = Pace::default();
        let start = Instant::now();
        for n in 0..40 {
            let now = start + Duration::from_secs(n);
            pace.sent(now, 0.0);
            pace.answered(now, quota(1500, 1400));
        }
        let ceiling = pace.limited(start + Duration::from_secs(40), false);
        assert_eq!(ceiling, Some(20.0));
        pace.bound(ceiling);
        let resumed = start + Duration::from_secs(100);
        assert_eq!(pace.turn(resumed, 0), Turn::Send);
        pace.sent(resumed, 0.0);
        pace.answered(resumed, None);
        let Turn::Wait(first) = pace.turn(resumed, 0) else {
            panic!("the next request must wait");
        };
        assert!(first <= Duration::from_secs(3), "{first:?}");
        let next = resumed + first;
        pace.sent(next, 0.0);
        pace.answered(next, None);
        assert_eq!(pace.turn(next, 0), Turn::Wait(Duration::from_secs(3)));
    }

    #[rstest]
    fn an_answer_without_quota_headers_returns_to_the_unmeasured_ceiling() {
        let mut pace = Pace::default();
        let now = Instant::now();
        for _ in 0..100 {
            pace.answered(now, quota(30_000, 30_000));
        }
        assert_eq!(pace.turn(now, MEASURED_PARALLEL - 1), Turn::Send);
        pace.answered(now, None);
        assert_eq!(pace.turn(now, UNMEASURED_PARALLEL), Turn::Busy);
        assert_eq!(pace.turn(now, UNMEASURED_PARALLEL - 1), Turn::Send);
    }

    #[rstest]
    fn unknown_quota_is_capped_only_by_the_top_rate() {
        let mut pace = Pace::default();
        let now = Instant::now();
        pace.sent(now, 0.0);
        pace.sent(now, 0.0);
        assert_eq!(
            pace.turn(now, 0),
            Turn::Wait(MINUTE.div_f64(TOP_PER_MINUTE) * 2)
        );
    }
}
