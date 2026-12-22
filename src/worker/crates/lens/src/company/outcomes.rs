use super::{analysis::read_rows, dashboard};
use crate::{Error, State};
use litellm_storage_clickhouse::insert_encoded_rows;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

const MAX_OUTCOMES: usize = 500;
const MAX_LINKS: usize = 100;
const MAX_SOURCE: usize = 32;
const MAX_EXTERNAL_ID: usize = 256;
const MAX_URL: usize = 2048;
const MAX_TITLE: usize = 512;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Status {
    Open,
    Completed,
    Abandoned,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Outcome {
    source: String,
    external_id: String,
    status: Status,
    #[serde(default)]
    url: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    trace_refs: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Batch {
    outcomes: Vec<Outcome>,
}

#[derive(Debug, PartialEq, Serialize)]
pub(super) struct Recorded {
    outcomes: usize,
    links: usize,
}

fn valid_source(source: &str) -> bool {
    (1..=MAX_SOURCE).contains(&source.len())
        && source
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_' || c == b'-')
}

fn valid_text(value: &str, max: usize) -> bool {
    value.len() <= max && !value.chars().any(char::is_control)
}

fn valid_url(url: &str) -> bool {
    url.is_empty()
        || (valid_text(url, MAX_URL) && (url.starts_with("https://") || url.starts_with("http://")))
}

fn valid_trace_ref(reference: &str) -> bool {
    reference.len() == 64 && reference.bytes().all(|c| c.is_ascii_hexdigit())
}

fn check(outcome: &Outcome) -> Result<(), &'static str> {
    if !valid_source(&outcome.source) {
        return Err("Use a source of up to 32 lowercase letters, digits, dashes or underscores");
    }
    if outcome.external_id.is_empty() || !valid_text(&outcome.external_id, MAX_EXTERNAL_ID) {
        return Err("Send an external_id of 1 to 256 characters");
    }
    if !valid_url(&outcome.url) || !valid_text(&outcome.title, MAX_TITLE) {
        return Err("Send an http(s) url and a title of up to 512 characters");
    }
    if outcome.trace_refs.len() > MAX_LINKS
        || !outcome.trace_refs.iter().all(|r| valid_trace_ref(r))
    {
        return Err("Send up to 100 trace references per outcome");
    }
    Ok(())
}

impl Batch {
    pub(super) fn check(&self) -> Result<(), &'static str> {
        if self.outcomes.is_empty() || self.outcomes.len() > MAX_OUTCOMES {
            return Err("Send 1 to 500 outcomes");
        }
        self.outcomes.iter().try_for_each(check)
    }
}

fn token(table: &str, lines: &str) -> String {
    Sha256::digest(format!("{table}\0{lines}"))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

async fn insert(state: &State, table: &str, lines: &[String]) -> Result<(), Error> {
    if lines.is_empty() {
        return Ok(());
    }
    let storage = state.storage.config.storage();
    let body = lines.join("\n");
    insert_encoded_rows(
        &state.storage.client,
        storage.writer(),
        storage.database(),
        table,
        &token(table, &body),
        &body,
    )
    .await?;
    Ok(())
}

pub(super) async fn record(state: &State, batch: &Batch) -> Result<Recorded, Error> {
    let now = chrono::Utc::now()
        .format("%Y-%m-%d %H:%M:%S%.3f")
        .to_string();
    let outcomes: Vec<String> = batch
        .outcomes
        .iter()
        .map(|o| {
            json!({"Source":o.source,"ExternalId":o.external_id,"Status":o.status,"Url":o.url,"Title":o.title,"UpdatedAt":now})
                .to_string()
        })
        .collect();
    let links: Vec<String> = batch
        .outcomes
        .iter()
        .flat_map(|o| {
            o.trace_refs.iter().map(|reference| {
                json!({"TraceRef":reference.to_ascii_uppercase(),"Source":o.source,"ExternalId":o.external_id,
                       "Method":"api","LinkedAt":now})
                .to_string()
            })
        })
        .collect();
    insert(state, "lens_outcomes", &outcomes).await?;
    insert(state, "lens_outcome_links", &links).await?;
    Ok(Recorded {
        outcomes: outcomes.len(),
        links: links.len(),
    })
}

#[derive(Deserialize, Serialize)]
struct Facet {
    #[serde(skip_serializing)]
    dim: String,
    label: String,
    spend: f64,
    sessions: u64,
    outcome_sessions: u64,
    outcome_spend: f64,
    outcomes: u64,
    completed: u64,
}

fn grouped(facets: Vec<Facet>) -> Value {
    let empty = json!({"label":"","spend":0.0,"sessions":0,"outcome_sessions":0,"outcome_spend":0.0,"outcomes":0,"completed":0});
    let initial: Map<String, Value> = ["teams", "users", "models", "work", "days", "sources"]
        .into_iter()
        .map(|dim| (dim.to_owned(), json!([])))
        .chain(std::iter::once(("totals".to_owned(), empty)))
        .collect();
    let groups = facets.into_iter().fold(initial, |mut groups, facet| {
        let dim = facet.dim.clone();
        let value = json!(facet);
        match groups.get_mut(&dim) {
            Some(Value::Array(rows)) => rows.push(value),
            Some(slot) => *slot = value,
            None => {}
        }
        groups
    });
    Value::Object(groups)
}

pub(super) async fn read(
    state: &State,
    window: &dashboard::Window<'_>,
    config: &super::Config,
) -> Result<Value, Error> {
    let params = dashboard::scored_params(state, window, config).await?;
    let sql = dashboard::scored_sql(window, config, include_str!("outcomes.sql"));
    let reader = state.storage.config.storage().reader().for_aggregation();
    let facets = read_rows::<Facet>(state, &reader, &sql, &params).await?;
    Ok(grouped(facets))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    const REFERENCE: &str = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

    fn batch(value: Value) -> Batch {
        serde_json::from_value(value).unwrap()
    }

    #[rstest]
    #[case::github_pr(json!({"source":"github","external_id":"org/repo#42","status":"completed",
                             "url":"https://github.com/org/repo/pull/42","trace_refs":[REFERENCE]}))]
    #[case::status_only(json!({"source":"posthog","external_id":"feature-flag:checkout","status":"open"}))]
    fn accepts_well_formed_outcomes(#[case] outcome: Value) {
        assert_eq!(batch(json!({"outcomes":[outcome]})).check(), Ok(()));
    }

    #[rstest]
    #[case::uppercase_source(json!({"source":"GitHub","external_id":"x","status":"open"}))]
    #[case::empty_external_id(json!({"source":"github","external_id":"","status":"open"}))]
    #[case::control_characters(json!({"source":"github","external_id":"a\nb","status":"open"}))]
    #[case::non_http_url(json!({"source":"github","external_id":"x","status":"open","url":"javascript:alert(1)"}))]
    #[case::short_trace_ref(json!({"source":"github","external_id":"x","status":"open","trace_refs":["abc"]}))]
    #[case::non_hex_trace_ref(json!({"source":"github","external_id":"x","status":"open","trace_refs":[REFERENCE.replace('a', "z")]}))]
    fn rejects_malformed_outcomes(#[case] outcome: Value) {
        assert!(batch(json!({"outcomes":[outcome]})).check().is_err());
    }

    #[rstest]
    #[case::empty(0)]
    #[case::too_many(MAX_OUTCOMES + 1)]
    fn rejects_batches_outside_the_size_limit(#[case] size: usize) {
        let outcome = json!({"source":"github","external_id":"x","status":"open"});
        assert!(
            batch(json!({"outcomes": vec![outcome; size]}))
                .check()
                .is_err()
        );
    }

    #[rstest]
    fn rejects_unknown_statuses() {
        let parsed = serde_json::from_value::<Batch>(
            json!({"outcomes":[{"source":"github","external_id":"x","status":"merged"}]}),
        );
        assert!(parsed.is_err());
    }

    #[rstest]
    fn groups_facets_by_dimension_and_keeps_totals_when_empty() {
        let facet = |dim: &str, label: &str, spend: f64| Facet {
            dim: dim.into(),
            label: label.into(),
            spend,
            sessions: 1,
            outcome_sessions: 1,
            outcome_spend: spend,
            outcomes: 1,
            completed: 0,
        };
        let value = grouped(vec![
            facet("totals", "", 3.0),
            facet("work", "feature", 2.0),
            facet("work", "bugfix", 1.0),
        ]);
        assert_eq!(value["totals"]["spend"], 3.0);
        assert_eq!(value["work"][0]["label"], "feature");
        assert_eq!(value["work"][1]["label"], "bugfix");
        assert_eq!(value["sources"], json!([]));
        assert_eq!(grouped(Vec::new())["totals"]["sessions"], 0);
    }
}
