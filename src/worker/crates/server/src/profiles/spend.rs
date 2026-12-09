use std::{collections::BTreeMap, sync::Arc};

use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, Method},
};
use lens_auth::SessionRepository;
use lens_contract::profiles::ProfileSource;
use serde::{Deserialize, Serialize};

use super::{
    App, MAX_RUNS, MAX_SPANS, ProfileHttpError, ProfileStore, View, WindowQuery,
    aggregate::{Run, run_key, source, trace_ref},
    auth, load_runs, scope,
    taxonomy::TaxonomyStore,
};

const MAX_AGENTS: u32 = 24;
const MAX_AGE_MS: i64 = 31 * 86_400_000;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Group {
    Work,
    Tool,
    Model,
    Team,
}

#[derive(Deserialize)]
pub(super) struct SpendQuery {
    start_ms: i64,
    end_ms: i64,
    group: Group,
}

#[derive(Default, Serialize)]
struct Figures {
    spend: Option<f64>,
    requests: u64,
    priced: u64,
    classified: u64,
}

#[derive(Serialize)]
struct Ref {
    id: String,
    start_ms: i64,
}

#[derive(Default, Serialize)]
struct Period {
    #[serde(flatten)]
    figures: Figures,
    #[serde(skip)]
    traces: BTreeMap<String, Ref>,
    trace_count: usize,
}

#[derive(Default, Serialize)]
struct Comparison {
    current: Period,
    previous: Period,
}

#[derive(Default, Serialize)]
pub(super) struct Spend {
    current: Figures,
    previous: Figures,
    rows: BTreeMap<String, Comparison>,
    partial: bool,
}

impl Figures {
    fn add(&mut self, cost: Option<f64>, classified: bool) {
        self.requests += 1;
        self.classified += u64::from(classified);
        if let Some(cost) = cost {
            self.priced += 1;
            self.spend = Some(self.spend.unwrap_or(0.0) + cost);
        }
    }
}

impl Spend {
    fn add(
        &mut self,
        group: Group,
        start: i64,
        run: Run,
        cost: Option<f64>,
        tool: &str,
        model: &str,
    ) {
        let classified = matches!(
            source(&run.profile_id),
            ProfileSource::Recorded | ProfileSource::Enhanced
        );
        let key = match group {
            Group::Work if classified => run.category.as_str(),
            Group::Work => "",
            Group::Tool => tool,
            Group::Model => model,
            Group::Team => &run.team_id,
        };
        let key = if key.is_empty() {
            match group {
                Group::Work => "Unclassified",
                Group::Team => "No team",
                _ => "Unknown",
            }
        } else {
            key
        };
        let row = self.rows.entry(key.to_owned()).or_default();
        let (total, period) = if run.start_ms >= start {
            (&mut self.current, &mut row.current)
        } else {
            (&mut self.previous, &mut row.previous)
        };
        total.add(cost, classified);
        period.figures.add(cost, classified);
        let reference = trace_ref(&run);
        period.traces.entry(reference).or_insert(Ref {
            id: run.trace_id,
            start_ms: run.start_ms,
        });
        period.trace_count = period.traces.len();
    }
}

pub(super) async fn read<R: SessionRepository, S: ProfileStore + TaxonomyStore>(
    State(app): State<Arc<App<R, S>>>,
    headers: HeaderMap,
    method: Method,
    Query(query): Query<SpendQuery>,
) -> Result<Json<Spend>, ProfileHttpError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let scope = scope(&identity)?;
    Ok(Json(comparison(&app.store, scope, &query).await?))
}

async fn comparison<S: ProfileStore + TaxonomyStore>(
    store: &S,
    scope: super::ReadAccessParams,
    query: &SpendQuery,
) -> Result<Spend, ProfileHttpError> {
    let duration = query
        .end_ms
        .checked_sub(query.start_ms)
        .filter(|duration| (1..=MAX_AGE_MS).contains(duration))
        .ok_or(ProfileHttpError::Invalid(
            "Select a time range of at most 31 days",
        ))?;
    let prior = query
        .start_ms
        .checked_sub(duration)
        .filter(|start| *start >= 0)
        .ok_or(ProfileHttpError::Invalid("Invalid previous period"))?;
    let agents = store
        .spend_agents(scope.clone(), prior, query.end_ms, MAX_AGENTS + 1)
        .await?;
    let mut partial = agents.len() > MAX_AGENTS as usize;
    let mut unique = BTreeMap::new();
    for agent in agents.into_iter().take(MAX_AGENTS as usize) {
        let loaded = load_runs(
            store,
            &scope,
            &WindowQuery {
                agent,
                start_ms: prior,
                end_ms: query.end_ms,
                profile_id: None,
                signal_id: None,
                flow_model: None,
                flow_harness: None,
            },
        )
        .await?;
        partial |= loaded.truncated;
        for mut run in loaded.runs.iter().cloned() {
            run.category = loaded.name(&run.profile_id);
            unique
                .entry(run_key(&run))
                .and_modify(|other: &mut Run| {
                    if run.profile_id != other.profile_id || run.category != other.category {
                        other.profile_id = "unclassified".into();
                        other.category = "Unclassified".into();
                    }
                })
                .or_insert(run);
        }
    }
    let mut runs: Vec<_> = unique.into_values().collect();
    runs.sort_by_key(|run| std::cmp::Reverse(run.start_ms));
    partial |= runs.len() > MAX_RUNS as usize;
    runs.truncate(MAX_RUNS as usize);
    let calls = store.calls(scope, runs.clone(), MAX_SPANS).await?;
    let view = View {
        runs: &runs,
        calls: &calls,
        agent: "",
        truncated: partial,
    };
    let mut response = Spend {
        partial: partial || view.coverage().runs_resolved < runs.len() as u64,
        ..Spend::default()
    };
    for (run, cost, tool, model) in view.spend_requests() {
        response.add(query.group, query.start_ms, run, cost, &tool, &model);
    }
    Ok(response)
}

#[derive(Deserialize)]
pub(super) struct TracesQuery {
    start_ms: i64,
    end_ms: i64,
    group: Group,
    label: String,
    previous: bool,
    #[serde(default)]
    offset: usize,
}

pub(super) async fn traces<R: SessionRepository, S: ProfileStore + TaxonomyStore>(
    State(app): State<Arc<App<R, S>>>,
    headers: HeaderMap,
    method: Method,
    Query(query): Query<TracesQuery>,
) -> Result<Json<litellm_traces::TracePage>, ProfileHttpError> {
    let identity = auth::identity(&app.authentication, &headers, &method).await?;
    let scope = scope(&identity)?;
    let spend = SpendQuery {
        start_ms: query.start_ms,
        end_ms: query.end_ms,
        group: query.group,
    };
    let mut totals = comparison(&app.store, scope.clone(), &spend).await?;
    let mut refs: Vec<_> = totals
        .rows
        .remove(&query.label)
        .map(|row| {
            if query.previous {
                row.previous
            } else {
                row.current
            }
        })
        .unwrap_or_default()
        .traces
        .into_iter()
        .collect();
    refs.sort_by(|(a, ar), (b, br)| (br.start_ms, b).cmp(&(ar.start_ms, a)));
    let end = query.offset.saturating_add(50);
    let next_cursor = (end < refs.len()).then(|| end.to_string());
    let (refs, ids) = refs
        .into_iter()
        .skip(query.offset)
        .take(50)
        .map(|(reference, run)| (reference, run.id))
        .unzip();
    Ok(Json(litellm_traces::TracePage {
        data: app.store.spend_summaries(scope, ids, refs).await?,
        next_cursor,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[rstest]
    fn separates_periods_and_never_turns_unpriced_into_zero() {
        let run = Run {
            trace_id: "a".into(),
            team_id: "team".into(),
            api_key_hash: "key".into(),
            start_ms: 10,
            end_ms: 11,
            profile_id: "recorded:Testing".into(),
            category: "Testing".into(),
            input_preview: String::new(),
            agent_count: 1,
            classification_pending: false,
        };
        let mut comparison = Spend::default();
        comparison.add(Group::Work, 10, run.clone(), Some(0.25), "codex", "model");
        comparison.add(Group::Work, 10, run.clone(), None, "codex", "model");
        comparison.add(Group::Work, 11, run, None, "codex", "model");
        let row = &comparison.rows["Testing"];
        assert_eq!(row.current.figures.spend, Some(0.25));
        assert_eq!(
            (row.current.figures.requests, row.current.figures.priced),
            (2, 1)
        );
        assert_eq!(row.current.traces.len(), 1);
        assert_eq!(row.previous.figures.spend, None);
        assert_eq!(row.previous.figures.classified, 1);
    }
}
