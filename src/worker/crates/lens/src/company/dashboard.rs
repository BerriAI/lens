use super::analysis::rows;
use crate::{Error, State};
use litellm_storage_clickhouse::Parameter;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, OnceLock},
};

#[derive(Debug, Deserialize)]
struct Usage {
    id: String,
    title: String,
    trace_input: u64,
    trace_output: u64,
    team: String,
    user: String,
    day: String,
    model: String,
    #[serde(rename = "ref")]
    trace_ref: String,
    session: String,
    calls: u64,
    priced: u64,
    spend: f64,
    input: u64,
    output: u64,
    cached: u64,
    failed_cost: f64,
    tools: u64,
    errors: u64,
    work: String,
    scores: BTreeMap<String, f64>,
    cache_candidate: u64,
    page_candidate: u64,
    routine: bool,
    offline: bool,
    analyzed: i64,
}
#[derive(Default, Serialize)]
struct Metrics {
    spend: f64,
    input: u64,
    output: u64,
    cached: u64,
    calls: u64,
    priced: u64,
    sessions: usize,
    #[serde(skip)]
    ids: BTreeSet<String>,
}
impl Metrics {
    fn add(&mut self, row: &Usage) {
        self.spend += row.spend;
        self.input += row.input;
        self.output += row.output;
        self.cached += row.cached;
        self.calls += row.calls;
        self.priced += row.priced;
        if self.ids.insert(row.session.clone()) {
            self.sessions += 1
        }
    }
}
#[derive(Default, Serialize)]
struct Opportunity {
    dollars: f64,
    traces: BTreeSet<String>,
    users: BTreeSet<String>,
    teams: BTreeMap<String, f64>,
}
fn price(model: &str, key: &str) -> Option<f64> {
    static CATALOG: OnceLock<Option<Arc<lens_analysis::Catalog>>> = OnceLock::new();
    let catalog = CATALOG
        .get_or_init(|| lens_analysis::bundled_catalog().ok())
        .as_ref()?;
    let entry = catalog
        .lookup(model)
        .or_else(|| {
            model
                .split_once('/')
                .and_then(|(_, name)| catalog.lookup(name))
        })?
        .entry;
    entry.fields().get(key)?.as_f64()
}
fn suggestions(r: &Usage) -> Vec<(String, f64)> {
    if r.spend <= 0. || r.trace_ref.is_empty() {
        return Vec::new();
    }
    let mut items = Vec::new();
    if r.failed_cost > 0. {
        items.push(("failures".into(), r.failed_cost))
    }
    if r.priced != r.calls {
        return items;
    }
    let cost = |model: &str, batch: bool| -> Option<f64> {
        let (i, o) = if batch {
            (
                "input_cost_per_token_batches",
                "output_cost_per_token_batches",
            )
        } else {
            ("input_cost_per_token", "output_cost_per_token")
        };
        let input = price(model, i)?;
        let cache = if batch || r.cached == 0 {
            input
        } else {
            price(model, "cache_read_input_token_cost")?
        };
        Some(
            r.input.saturating_sub(r.cached) as f64 * input
                + r.cached as f64 * cache
                + r.output as f64 * price(model, o)?,
        )
    };
    if let Some(unit) = price(&r.model, "input_cost_per_token") {
        if r.page_candidate > 0 {
            items.push((
                "pages".into(),
                (unit * r.page_candidate as f64).min(r.spend),
            ));
        }
        if r.cache_candidate > 0
            && r.model.contains("gpt")
            && let Some(read) = price(&r.model, "cache_read_input_token_cost")
            && unit > read
        {
            items.push((
                "cache".into(),
                ((unit - read) * r.cache_candidate as f64).min(r.spend),
            ));
        }
    }
    if r.offline
        && let Some(batch) = cost(&r.model, true)
        && batch < r.spend
    {
        items.push(("batch".into(), r.spend - batch));
    }
    if r.routine {
        let alternative = if r.model.contains("claude") {
            "claude-haiku-4-5"
        } else if r.model.contains("gpt-6") {
            "gpt-6-luna"
        } else if r.model.contains("gpt") {
            "gpt-5-nano"
        } else {
            return items;
        };
        if alternative != r.model
            && let Some(trial) = cost(alternative, false)
            && trial < r.spend
        {
            items.push((format!("model:{alternative}"), r.spend - trial));
        }
    }
    items
}
pub(super) async fn read(
    state: &State,
    user: &str,
    team: &str,
    start: chrono::NaiveDate,
    end: chrono::NaiveDate,
    config: &super::Config,
) -> Result<Value, Error> {
    let params = BTreeMap::from([
        (
            "revision".into(),
            Parameter::Unsigned(config.analysis_revision()),
        ),
        ("user".into(), Parameter::Text(user.into())),
        ("team".into(), Parameter::Text(team.into())),
        ("start".into(), Parameter::Text(start.to_string())),
        ("end".into(), Parameter::Text(end.to_string())),
    ]);
    let source = rows::<Usage>(state, include_str!("usage.sql"), &params).await?;
    let mut totals = Metrics::default();
    let mut groups: BTreeMap<&str, BTreeMap<&str, Metrics>> = BTreeMap::new();
    let mut opportunities: BTreeMap<String, Opportunity> = BTreeMap::new();
    let mut scores: BTreeMap<&str, &BTreeMap<String, f64>> = BTreeMap::new();
    let mut matches: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut user_teams: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut model_traces: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut top: BTreeMap<&str, (&Usage, Metrics, BTreeSet<&str>)> = BTreeMap::new();
    let mut work_traces: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    let mut updated = 0;
    let mut savings = 0.;
    for row in &source {
        totals.add(row);
        if !row.user.is_empty() && !row.team.is_empty() {
            user_teams.entry(&row.user).or_default().insert(&row.team);
        }
        if !row.trace_ref.is_empty() {
            let session = top
                .entry(&row.trace_ref)
                .or_insert_with(|| (row, Metrics::default(), BTreeSet::new()));
            session.1.add(row);
            session.2.insert(&row.model);
            model_traces
                .entry(&row.model)
                .or_default()
                .insert(&row.trace_ref);
        }
        let work = if row.work.is_empty() {
            if row.trace_ref.is_empty() {
                "Gateway only"
            } else {
                "Awaiting analysis"
            }
        } else {
            &row.work
        };
        for (dimension, label) in [
            ("teams", row.team.as_str()),
            ("users", &row.user),
            ("models", &row.model),
            ("work", work),
            ("days", &row.day),
        ] {
            groups
                .entry(dimension)
                .or_default()
                .entry(if label.is_empty() {
                    "Unattributed"
                } else {
                    label
                })
                .or_default()
                .add(row);
        }
        if !row.trace_ref.is_empty() {
            work_traces.entry(work).or_default().insert(&row.trace_ref);
        }
        for signal in &config.signals {
            let active = match signal.rule {
                super::Rule::Decision { .. } => row.scores.contains_key(&signal.id),
                super::Rule::Metadata { field, minimum } => {
                    (match field {
                        super::Field::ToolCalls => row.tools,
                        super::Field::ToolErrors => row.errors,
                        super::Field::InputTokens => row.trace_input,
                        super::Field::OutputTokens => row.trace_output,
                    }) >= minimum
                }
            };
            if active && !row.trace_ref.is_empty() {
                matches
                    .entry(&signal.id)
                    .or_default()
                    .insert(&row.trace_ref);
            }
        }
        if !row.scores.is_empty() && !row.trace_ref.is_empty() {
            scores.insert(&row.trace_ref, &row.scores);
        }
        updated = updated.max(row.analyzed);
        let scenarios = suggestions(row);
        savings += scenarios.iter().map(|(_, s)| *s).fold(0., f64::max);
        for (key, amount) in scenarios {
            let entry = opportunities.entry(key).or_default();
            entry.dollars += amount;
            entry.traces.insert(row.trace_ref.clone());
            entry.users.insert(row.user.clone());
            *entry.teams.entry(row.team.clone()).or_default() += amount;
        }
    }
    let mut top: Vec<_> = top.into_values().collect();
    top.sort_unstable_by(|a, b| b.1.spend.total_cmp(&a.1.spend));
    let top_sessions:Vec<_>=top.into_iter().take(4).map(|(r,m,models)|json!({"id":r.id,"ref":r.trace_ref,"title":r.title,"work":r.work,"model":models.into_iter().collect::<Vec<_>>().join(", "),"metrics":m})).collect();
    Ok(
        json!({"top_sessions":top_sessions,"user_teams":user_teams,"model_traces":model_traces,"totals":totals,"groups":groups,"opportunities":opportunities,"signals":matches,"scores":scores,"work_traces":work_traces,"updated":updated,"savings":savings}),
    )
}
