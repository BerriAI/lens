use super::analysis::{read_rows, rows};
use crate::{Error, State};
use litellm_storage_clickhouse::Parameter;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::{Arc, OnceLock},
};

#[derive(Default, Deserialize)]
struct Facet {
    dim: String,
    label: String,
    #[serde(flatten)]
    metrics: Metrics,
    traces: u64,
    users: u64,
    dollars: f64,
    team_dollars: (Vec<String>, Vec<f64>),
    teams: Vec<String>,
    updated: i64,
    savings: f64,
    metadata_savings: f64,
    #[serde(rename = "difficulty_sum")]
    difficulty: f64,
    rated: u64,
}
#[derive(Default, Deserialize, Serialize)]
struct Metrics {
    spend: f64,
    input: u64,
    output: u64,
    cached: u64,
    calls: u64,
    priced: u64,
    sessions: u64,
}
impl std::ops::AddAssign for Metrics {
    fn add_assign(&mut self, other: Self) {
        self.spend += other.spend;
        self.input += other.input;
        self.output += other.output;
        self.cached += other.cached;
        self.calls += other.calls;
        self.priced += other.priced;
        self.sessions += other.sessions;
    }
}

#[derive(Deserialize)]
struct GatewayFacet {
    dim: String,
    label: String,
    #[serde(flatten)]
    metrics: Metrics,
    teams: Vec<String>,
}
#[derive(Deserialize)]
struct Top {
    #[serde(rename = "ref")]
    trace_ref: String,
    id: String,
    title: String,
    work: String,
    model: String,
    #[serde(flatten)]
    metrics: Metrics,
}
#[derive(Deserialize)]
struct Named {
    model: String,
}
#[derive(Deserialize)]
struct WorkModel {
    work: String,
    model: (String, String, String),
}
#[derive(Deserialize, Serialize)]
struct Match {
    #[serde(rename(deserialize = "ref"))]
    trace_ref: String,
    #[serde(rename(deserialize = "id"))]
    trace_id: String,
}

#[derive(Serialize)]
pub(super) struct MatchPage {
    data: Vec<Match>,
    next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    summaries: Option<Vec<litellm_traces::TraceSummary>>,
}

impl MatchPage {
    pub(super) async fn load_summaries(
        &mut self,
        state: &State,
        window: &Window<'_>,
    ) -> Result<(), Error> {
        let access = litellm_traces::query::named::ReadAccessParams {
            all_teams: window.user.is_empty() && window.team.is_empty(),
            user_id: window.user.to_owned(),
            team_ids: (!window.team.is_empty())
                .then(|| window.team.to_owned())
                .into_iter()
                .collect(),
        };
        let (ids, refs): (Vec<_>, Vec<_>) = self
            .data
            .iter()
            .map(|row| (row.trace_id.clone(), row.trace_ref.clone()))
            .unzip();
        let mut summaries = HashMap::new();
        if !refs.is_empty() {
            let _slot = crate::wait_for_read_slot(state.read_slots.acquire()).await?;
            let rows = state
                .storage
                .matched_summaries(&access, &ids, &refs)
                .await?;
            summaries.extend(rows.into_iter().map(|row| (row.trace_ref.clone(), row)));
        }
        self.summaries = Some(refs.iter().filter_map(|r| summaries.remove(r)).collect());
        Ok(())
    }
}
#[derive(Deserialize)]
struct Flagged {
    #[serde(rename = "ref")]
    trace_ref: String,
    tools: u64,
    errors: u64,
    trace_input: u64,
    trace_output: u64,
    scores: BTreeMap<String, f64>,
}
pub(super) struct Window<'a> {
    pub user: &'a str,
    pub team: &'a str,
    pub start: chrono::NaiveDate,
    pub end: chrono::NaiveDate,
    pub rolled: Option<i64>,
}
pub(super) const MATCH_PAGE: u64 = 50;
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
fn alternative(model: &str) -> &'static str {
    if model.contains("claude") {
        "claude-haiku-4-5"
    } else if model.contains("gpt-6") {
        "gpt-6-luna"
    } else if model.contains("gpt") {
        "gpt-5-nano"
    } else {
        ""
    }
}
fn prices(models: &[String]) -> String {
    let rows: Vec<Value> = models
        .iter()
        .map(|model| {
            let alt = alternative(model);
            json!([
                model,
                price(model, "input_cost_per_token"),
                price(model, "cache_read_input_token_cost"),
                price(model, "input_cost_per_token_batches"),
                price(model, "output_cost_per_token_batches"),
                alt,
                price(alt, "input_cost_per_token"),
                price(alt, "output_cost_per_token"),
                price(alt, "cache_read_input_token_cost"),
            ])
        })
        .collect();
    Value::Array(rows).to_string()
}
fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
fn flags_sql(config: &super::Config) -> String {
    let rules: Vec<String> = config
        .signals
        .iter()
        .filter(|signal| safe_id(&signal.id))
        .map(|signal| {
            let id = &signal.id;
            match signal.rule {
                super::Rule::Decision { .. } => {
                    format!("if(notEmpty(ref) AND mapContains(scores,'{id}'),'{id}','')")
                }
                super::Rule::Metadata { field, minimum } => {
                    let column = match field {
                        super::Field::ToolCalls => "tools",
                        super::Field::ToolErrors => "errors",
                        super::Field::InputTokens => "trace_input",
                        super::Field::OutputTokens => "trace_output",
                    };
                    format!("if(notEmpty(ref) AND {column}>={minimum},'{id}','')")
                }
            }
        })
        .collect();
    if rules.is_empty() {
        return "emptyArrayString()".into();
    }
    format!("arrayFilter(x -> notEmpty(x), [{}])", rules.join(","))
}
fn window_params(window: &Window<'_>, config: &super::Config) -> BTreeMap<String, Parameter> {
    BTreeMap::from([
        (
            "revision".into(),
            Parameter::Unsigned(config.analysis_revision()),
        ),
        ("user".into(), Parameter::Text(window.user.into())),
        ("team".into(), Parameter::Text(window.team.into())),
        ("start".into(), Parameter::Text(window.start.to_string())),
        ("end".into(), Parameter::Text(window.end.to_string())),
    ])
}
pub(super) async fn scored_params(
    state: &State,
    window: &Window<'_>,
    config: &super::Config,
) -> Result<BTreeMap<String, Parameter>, Error> {
    let mut params = window_params(window, config);
    let models = if window.rolled.is_some() {
        include_str!("rolled_models.sql")
    } else {
        include_str!("models.sql")
    };
    let models: Vec<String> = rows::<Named>(state, models, &params)
        .await?
        .into_iter()
        .map(|row| row.model)
        .collect();
    params.insert("prices".into(), Parameter::Text(prices(&models)));
    params.insert(
        "modeled".into(),
        Parameter::Unsigned(u64::from(!config.model.is_empty())),
    );
    Ok(params)
}
pub(super) fn scored_sql(window: &Window<'_>, config: &super::Config, tail: &str) -> String {
    let (sources, usage) = if window.rolled.is_some() {
        (
            include_str!("rolled_sources.sql"),
            include_str!("rolled_usage.sql"),
        )
    } else {
        (include_str!("usage_sources.sql"), include_str!("usage.sql"))
    };
    format!(
        "{sources}{}{tail}",
        usage.replace("/*FLAGS*/", &flags_sql(config))
    )
}
pub(super) async fn source_version(state: &State) -> Option<u64> {
    #[derive(Deserialize)]
    struct Version {
        version: u64,
    }
    let sql = "SELECT groupBitXor(cityHash64(table, name, hash_of_all_files)) AS version \
               FROM system.parts WHERE database=currentDatabase() AND active \
               AND table IN ('spend_logs','agent_traces_by_key','lens_company_work','otel_traces','lens_outcomes','lens_outcome_links') \
               HAVING count() > 0 SETTINGS output_format_json_quote_64bit_integers=0";
    rows::<Version>(state, sql, &BTreeMap::new())
        .await
        .ok()?
        .first()
        .map(|r| r.version)
}

pub(super) async fn directory(
    state: &State,
    start: chrono::NaiveDate,
    end: chrono::NaiveDate,
    search: &str,
    gateway: bool,
    started_only: bool,
) -> Result<Vec<Value>, Error> {
    let params = BTreeMap::from([
        ("start".into(), Parameter::Text(start.to_string())),
        ("end".into(), Parameter::Text(end.to_string())),
        ("search".into(), Parameter::Text(search.into())),
        ("gateway".into(), Parameter::Unsigned(u64::from(gateway))),
        (
            "started_only".into(),
            Parameter::Unsigned(u64::from(started_only)),
        ),
    ]);
    rows(state, include_str!("directory.sql"), &params).await
}

pub(super) async fn stored_responses(
    state: &State,
    start: chrono::NaiveDate,
    end: chrono::NaiveDate,
) -> u64 {
    #[derive(Deserialize)]
    struct Stored {
        responses: u64,
    }
    let sql = "SELECT sum(rows) AS responses FROM system.parts \
               WHERE database=currentDatabase() AND active AND table='spend_logs' \
               AND max_time >= toDateTime({start:String},'UTC') \
               AND min_time < toDateTime({end:String},'UTC') + INTERVAL 1 DAY \
               SETTINGS output_format_json_quote_64bit_integers=0";
    let params = BTreeMap::from([
        ("start".into(), Parameter::Text(start.to_string())),
        ("end".into(), Parameter::Text(end.to_string())),
    ]);
    rows::<Stored>(state, sql, &params)
        .await
        .ok()
        .and_then(|found| found.first().map(|row| row.responses))
        .unwrap_or(0)
}

pub(super) async fn breakdown(
    state: &State,
    window: &Window<'_>,
    config: &super::Config,
) -> Result<Value, Error> {
    let sql = concat!(
        include_str!("usage_sources.sql"),
        include_str!("breakdown.sql")
    );
    let params = window_params(window, config);
    let work = rows::<Value>(state, sql, &params).await?;
    if window.rolled.is_some() {
        let models = include_str!("rolled_breakdown_models.sql");
        match rows::<Value>(state, models, &params).await {
            Ok(groups) => {
                let mut groups = groups.into_iter();
                let billing = groups.next().filter(|row| row["kind"] == "billing");
                let rows = if work.is_empty() {
                    groups.collect()
                } else {
                    work
                };
                return Ok(json!({"rows": rows, "billing": billing}));
            }
            Err(error) if work.is_empty() => return Err(error),
            Err(_) => {}
        }
    }
    if !work.is_empty() {
        return Ok(json!({"rows": work}));
    }
    let models = concat!(
        include_str!("usage_sources.sql"),
        include_str!("breakdown_models.sql")
    );
    const PREVIEW_LIMIT: u64 = 2_000;
    let mut params = params;
    params.insert("preview_limit".into(), Parameter::Unsigned(PREVIEW_LIMIT));
    let mut groups = rows::<Value>(state, models, &params).await?;
    let observed: u64 = groups
        .iter()
        .filter_map(|row| row["responses"].as_u64())
        .sum();
    groups.truncate(6);
    if observed == PREVIEW_LIMIT {
        return Ok(json!({"rows": groups, "sample_size": observed}));
    }
    Ok(json!({"rows": groups}))
}

pub(super) async fn pending(
    state: &State,
    window: &Window<'_>,
    config: &super::Config,
) -> Result<Value, Error> {
    #[derive(Deserialize)]
    struct Count {
        sessions: u64,
    }
    let mut params = window_params(window, config);
    params.insert(
        "modeled".into(),
        Parameter::Unsigned(u64::from(!config.model.is_empty())),
    );
    let sql = concat!(
        include_str!("usage_sources.sql"),
        include_str!("pending.sql")
    );
    let reader = state.storage.config.storage().reader().for_span_content();
    let count = read_rows::<Count>(state, &reader, sql, &params).await?;
    Ok(json!({"sessions": count.first().ok_or(Error::Unavailable)?.sessions}))
}

pub(super) async fn work_models(
    state: &State,
    window: &Window<'_>,
    config: &super::Config,
) -> Result<Value, Error> {
    let mut params = window_params(window, config);
    params.insert(
        "modeled".into(),
        Parameter::Unsigned(u64::from(!config.model.is_empty())),
    );
    let storage = state.storage.config.storage();
    let (sql, reader) = if window.rolled.is_some() {
        (
            concat!(
                include_str!("rolled_sources.sql"),
                include_str!("rolled_work_bills.sql"),
                include_str!("work_models.sql")
            ),
            storage.reader().for_rollup(),
        )
    } else {
        (
            concat!(
                include_str!("usage_sources.sql"),
                ", work_bills AS (SELECT ref, model, response_id, JSONExtractString(metadata,'usage_object','service_tier') AS billed_tier, toUInt64(1) AS weight FROM linked_spend) ",
                include_str!("work_models.sql")
            ),
            storage.reader().clone(),
        )
    };
    let models: BTreeMap<_, _> = read_rows::<WorkModel>(state, &reader, sql, &params)
        .await?
        .into_iter()
        .map(|row| {
            let (model, effort, tier) = row.model;
            let label = [model, effort, tier]
                .into_iter()
                .filter(|value| !value.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            (row.work, label)
        })
        .collect();
    Ok(json!(models))
}
#[derive(Deserialize)]
struct DisplayName {
    kind: String,
    id: String,
    label: String,
    seen: i64,
}

#[derive(Default)]
struct ResolvedNames {
    user_emails: BTreeMap<String, String>,
    team_names: BTreeMap<String, String>,
    team_orgs: BTreeMap<String, String>,
    user_orgs: BTreeMap<String, Vec<String>>,
}

async fn resolve_names(
    state: &State,
    reader: &litellm_storage_clickhouse::Connection,
    window: &Window<'_>,
    users: Vec<String>,
    teams: Vec<String>,
    user_teams: &BTreeMap<String, Vec<String>>,
) -> Result<ResolvedNames, Error> {
    let mut resolved = ResolvedNames::default();
    if users.is_empty() && teams.is_empty() {
        return Ok(resolved);
    }
    let params = BTreeMap::from([
        ("start".into(), Parameter::Text(window.start.to_string())),
        ("end".into(), Parameter::Text(window.end.to_string())),
        ("users".into(), Parameter::Strings(users)),
        ("teams".into(), Parameter::Strings(teams)),
    ]);
    let mut latest_emails: HashMap<String, (i64, String)> = HashMap::new();
    let mut user_orgs: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for row in read_rows::<DisplayName>(state, reader, include_str!("names.sql"), &params).await? {
        if row.id.is_empty() || row.label.is_empty() {
            continue;
        }
        match row.kind.as_str() {
            "user_email" => {
                let candidate = (row.seen, row.label);
                match latest_emails.get(&row.id) {
                    Some(current) if current >= &candidate => {}
                    _ => {
                        latest_emails.insert(row.id, candidate);
                    }
                }
            }
            "team_name" => {
                resolved.team_names.insert(row.id, row.label);
            }
            "team_org" => {
                resolved.team_orgs.insert(row.id, row.label);
            }
            "user_org" => {
                user_orgs.entry(row.id).or_default().insert(row.label);
            }
            _ => {}
        }
    }
    for (id, (_, email)) in latest_emails {
        resolved.user_emails.insert(id, email);
    }
    for (user, teams) in user_teams {
        for team in teams {
            if let Some(org) = resolved.team_orgs.get(team) {
                user_orgs
                    .entry(user.clone())
                    .or_default()
                    .insert(org.clone());
            }
        }
    }
    for (user, orgs) in user_orgs {
        resolved.user_orgs.insert(user, orgs.into_iter().collect());
    }
    Ok(resolved)
}

pub(super) async fn read(
    state: &State,
    window: &Window<'_>,
    config: &super::Config,
    include_work_models: bool,
) -> Result<Value, Error> {
    let mut params = scored_params(state, window, config).await?;
    params.insert("top_limit".into(), Parameter::Unsigned(4));
    let storage = state.storage.config.storage();
    let reader = storage.reader().for_aggregation();
    let (summary, gateway) = if window.rolled.is_some() {
        (
            include_str!("rolled_summary.sql"),
            include_str!("rolled_gateway.sql"),
        )
    } else {
        (
            include_str!("summary.sql"),
            concat!(
                include_str!("usage_sources.sql"),
                include_str!("gateway_summary.sql")
            ),
        )
    };
    let summary = scored_sql(window, config, summary);
    let top = if window.rolled.is_some() {
        concat!(
            ", top_rows AS (SELECT * FROM scored WHERE ref IN (SELECT ref FROM scored WHERE notEmpty(ref) GROUP BY ref ORDER BY sum(spend) DESC, ref LIMIT {top_limit:UInt64})) ",
            include_str!("top.sql")
        )
    } else {
        concat!(
            ", top_rows AS (SELECT * FROM scored) ",
            include_str!("top.sql")
        )
    };
    let top = scored_sql(window, config, top);
    let captured = read_rows::<Facet>(state, &reader, &summary, &params).await?;
    let mut facets: BTreeMap<_, _> = captured
        .into_iter()
        .map(|row| ((row.dim.clone(), row.label.clone()), row))
        .collect();
    for group in read_rows::<GatewayFacet>(state, &reader, gateway, &params).await? {
        let facet = facets
            .entry((group.dim.clone(), group.label.clone()))
            .or_insert_with(|| Facet {
                dim: group.dim,
                label: group.label,
                ..Default::default()
            });
        facet.metrics += group.metrics;
        facet.teams.extend(group.teams);
    }
    let top = if window.rolled.is_some() {
        read_rows::<Top>(state, &reader, &top, &params).await?
    } else {
        rows::<Top>(state, &top, &params).await?
    };
    let work_top_models = if include_work_models {
        work_models(state, window, config).await?
    } else {
        json!({})
    };
    let mut totals =
        json!({"spend":0.0,"input":0,"output":0,"cached":0,"calls":0,"priced":0,"sessions":0});
    let mut groups: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
    let mut opportunities = BTreeMap::new();
    let mut signals = BTreeMap::new();
    let mut user_teams = BTreeMap::new();
    let (mut updated, mut savings, mut metadata_savings) = (0, 0., 0.);
    for facet in facets.into_values() {
        match facet.dim.as_str() {
            "totals" => {
                updated = facet.updated;
                savings = facet.savings;
                metadata_savings = facet.metadata_savings;
                totals = json!(facet.metrics);
                totals["difficulty"] = json!(facet.difficulty);
                totals["rated"] = json!(facet.rated);
            }
            "opportunities" => {
                let teams: BTreeMap<_, _> = facet
                    .team_dollars
                    .0
                    .into_iter()
                    .zip(facet.team_dollars.1)
                    .collect();
                opportunities.insert(
                    facet.label,
                    json!({"dollars":facet.dollars,"traces":facet.traces,"users":facet.users,"teams":teams}),
                );
            }
            "signals" => {
                signals.insert(facet.label, facet.traces);
            }
            _ => {
                if facet.dim == "users" && !facet.teams.is_empty() && facet.label != "Unattributed"
                {
                    let mut teams = facet.teams;
                    teams.sort_unstable();
                    teams.dedup();
                    user_teams.insert(facet.label.clone(), teams);
                }
                let mut metrics = json!(facet.metrics);
                metrics["traces"] = json!(facet.traces);
                metrics["difficulty"] = json!(facet.difficulty);
                metrics["rated"] = json!(facet.rated);
                groups
                    .entry(facet.dim)
                    .or_default()
                    .insert(facet.label, metrics);
            }
        }
    }
    let mut user_ids = BTreeSet::new();
    if let Some(users) = groups.get("users") {
        user_ids.extend(
            users
                .keys()
                .filter(|id| id.as_str() != "Unattributed")
                .cloned(),
        );
    }
    let mut team_ids = BTreeSet::new();
    if let Some(teams) = groups.get("teams") {
        team_ids.extend(
            teams
                .keys()
                .filter(|id| id.as_str() != "Unattributed")
                .cloned(),
        );
    }
    for teams in user_teams.values() {
        team_ids.extend(
            teams
                .iter()
                .filter(|id| id.as_str() != "Unattributed")
                .cloned(),
        );
    }
    for opportunity in opportunities.values() {
        if let Some(teams) = opportunity.get("teams").and_then(Value::as_object) {
            team_ids.extend(
                teams
                    .keys()
                    .filter(|id| !id.is_empty() && id.as_str() != "Unattributed")
                    .cloned(),
            );
        }
    }
    let names = resolve_names(
        state,
        &reader,
        window,
        user_ids.into_iter().collect(),
        team_ids.into_iter().collect(),
        &user_teams,
    )
    .await?;
    let top_sessions: Vec<_> = top
        .into_iter()
        .map(|t| json!({"id":t.id,"ref":t.trace_ref,"title":t.title,"work":t.work,"model":t.model,"metrics":t.metrics}))
        .collect();
    Ok(
        json!({"top_sessions":top_sessions,"user_teams":user_teams,"user_emails":names.user_emails,"team_names":names.team_names,"team_orgs":names.team_orgs,"user_orgs":names.user_orgs,"totals":totals,"groups":groups,"work_top_models":work_top_models,"opportunities":opportunities,"signals":signals,"updated":updated,"savings":savings,"metadata_savings":metadata_savings,"exact":{"ready":true,"source":if window.rolled.is_some() {"rollup"} else {"direct"},"as_of":window.rolled.and_then(chrono::DateTime::from_timestamp_millis).map(|at| at.to_rfc3339())}}),
    )
}
pub(super) struct MatchList<'a> {
    pub offset: u64,
    pub agent: &'a str,
    pub include_internal: bool,
    pub chats_only: bool,
    pub last_activity: bool,
}

pub(super) async fn matches(
    state: &State,
    window: &Window<'_>,
    config: &super::Config,
    kind: &str,
    key: &str,
    list: MatchList<'_>,
) -> Result<MatchPage, Error> {
    let offset = list.offset;
    let mut params = window_params(window, config);
    params.insert("agent".into(), Parameter::Text(list.agent.into()));
    params.insert(
        "include_internal".into(),
        Parameter::Unsigned(u64::from(list.include_internal)),
    );
    params.insert(
        "last_activity".into(),
        Parameter::Unsigned(u64::from(list.last_activity)),
    );
    params.insert(
        "chats_only".into(),
        Parameter::Unsigned(u64::from(list.chats_only)),
    );
    params.insert("kind".into(), Parameter::Text(kind.into()));
    params.insert("key".into(), Parameter::Text(key.into()));
    params.insert("limit".into(), Parameter::Unsigned(MATCH_PAGE + 1));
    params.insert("offset".into(), Parameter::Unsigned(offset));
    if kind == "model" {
        let sql = if window.rolled.is_some() {
            concat!(
                include_str!("rolled_sources.sql"),
                ", model_bills AS (SELECT hex(raw) AS ref, if(empty(model),'Unattributed',toString(model)) AS name FROM linked_rows) ",
                include_str!("model_matches.sql"), include_str!("match_page.sql")
            )
            .to_owned()
        } else {
            concat!(
                include_str!("usage_sources.sql"),
                ", model_bills AS (SELECT ref, coalesce(nullIf(model,''),nullIf(model_group,''),'Unattributed') AS name FROM linked_spend WHERE notEmpty(ref)) ",
                include_str!("model_matches.sql"), include_str!("match_page.sql")
            )
            .replace("/*SPEND_FILTER*/", include_str!("model_spend_keys.sql"))
        };
        return Ok(match_page(
            rows::<Match>(state, &sql, &params).await?,
            offset,
        ));
    }
    params.insert(
        "modeled".into(),
        Parameter::Unsigned(u64::from(!config.model.is_empty())),
    );
    if matches!(kind, "work" | "signal") {
        #[derive(Deserialize)]
        struct Candidate {
            #[serde(flatten)]
            row: Match,
            crosses_start: u8,
        }
        let sql = concat!(
            include_str!("usage_sources.sql"),
            include_str!("capture_matches.sql"),
            include_str!("match_page.sql")
        )
        .replace("/*FLAGS*/", &flags_sql(config));
        let page: Vec<Candidate> = rows(state, &sql, &params).await?;
        if !page.iter().any(|entry| entry.crosses_start != 0) {
            return Ok(match_page(
                page.into_iter().map(|entry| entry.row).collect(),
                offset,
            ));
        }
    }
    params.extend(scored_params(state, window, config).await?);
    let sql = scored_sql(
        window,
        config,
        concat!(include_str!("matches.sql"), include_str!("match_page.sql")),
    );
    Ok(match_page(
        rows::<Match>(state, &sql, &params).await?,
        offset,
    ))
}

fn match_page(mut found: Vec<Match>, offset: u64) -> MatchPage {
    let next_cursor = (found.len() as u64 > MATCH_PAGE).then(|| (offset + MATCH_PAGE).to_string());
    found.truncate(MATCH_PAGE as usize);
    MatchPage {
        data: found,
        next_cursor,
        summaries: None,
    }
}
fn flagged(row: &Flagged, config: &super::Config) -> BTreeMap<String, f64> {
    config
        .signals
        .iter()
        .filter_map(|signal| match signal.rule {
            super::Rule::Decision { .. } => row
                .scores
                .get(&signal.id)
                .map(|score| (signal.id.clone(), *score)),
            super::Rule::Metadata { field, minimum } => ((match field {
                super::Field::ToolCalls => row.tools,
                super::Field::ToolErrors => row.errors,
                super::Field::InputTokens => row.trace_input,
                super::Field::OutputTokens => row.trace_output,
            }) >= minimum)
                .then(|| (signal.id.clone(), 1.)),
        })
        .collect()
}
pub(super) async fn flags(
    state: &State,
    window: &Window<'_>,
    config: &super::Config,
    refs: Vec<String>,
) -> Result<Value, Error> {
    let mut params = window_params(window, config);
    params.insert("refs".into(), Parameter::Strings(refs));
    let found = rows::<Flagged>(state, include_str!("flags.sql"), &params).await?;
    let flags: BTreeMap<_, _> = found
        .iter()
        .map(|row| (row.trace_ref.clone(), flagged(row, config)))
        .collect();
    Ok(json!(flags))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::company::{Config, Field, Rule, Signal};
    use rstest::rstest;

    fn config(signals: Vec<Signal>) -> Config {
        Config {
            signals,
            ..Config::default()
        }
    }
    fn signal(id: &str, rule: Rule) -> Signal {
        Signal {
            id: id.into(),
            name: id.into(),
            rule,
        }
    }

    #[rstest]
    #[case::claude("anthropic/claude-sonnet-4-5", "claude-haiku-4-5")]
    #[case::gpt_six("gpt-6", "gpt-6-luna")]
    #[case::gpt("openai/gpt-5", "gpt-5-nano")]
    #[case::unknown("gemini-pro", "")]
    fn routine_work_is_trialed_on_the_family_small_model(
        #[case] model: &str,
        #[case] expected: &str,
    ) {
        assert_eq!(alternative(model), expected);
    }

    #[rstest]
    fn flag_rules_skip_ids_that_could_change_the_query() {
        let sql = flags_sql(&config(vec![
            signal(
                "quote'",
                Rule::Decision {
                    question: "q".into(),
                    answer: Default::default(),
                    threshold: 0.9,
                },
            ),
            signal(
                "calls",
                Rule::Metadata {
                    field: Field::ToolCalls,
                    minimum: 3,
                },
            ),
            signal(
                "judged",
                Rule::Decision {
                    question: "q".into(),
                    answer: Default::default(),
                    threshold: 0.9,
                },
            ),
        ]));
        assert_eq!(
            sql,
            "arrayFilter(x -> notEmpty(x), [if(notEmpty(ref) AND tools>=3,'calls',''),if(notEmpty(ref) AND mapContains(scores,'judged'),'judged','')])"
        );
    }

    #[rstest]
    fn no_signals_yield_an_empty_flag_list() {
        assert_eq!(flags_sql(&config(Vec::new())), "emptyArrayString()");
    }

    #[rstest]
    #[case::threshold_met(2, &[("errors", 1.0), ("judged", 0.95)])]
    #[case::threshold_missed(1, &[("judged", 0.95)])]
    fn a_trace_reports_metadata_and_decision_flags(
        #[case] errors: u64,
        #[case] expected: &[(&str, f64)],
    ) {
        let row = Flagged {
            trace_ref: "r".into(),
            tools: 0,
            errors,
            trace_input: 0,
            trace_output: 0,
            scores: BTreeMap::from([("judged".to_owned(), 0.95), ("removed".to_owned(), 0.99)]),
        };
        let config = config(vec![
            signal(
                "errors",
                Rule::Metadata {
                    field: Field::ToolErrors,
                    minimum: 2,
                },
            ),
            signal(
                "judged",
                Rule::Decision {
                    question: "q".into(),
                    answer: Default::default(),
                    threshold: 0.9,
                },
            ),
        ]);
        let expected: BTreeMap<String, f64> = expected
            .iter()
            .map(|(id, score)| ((*id).to_owned(), *score))
            .collect();
        assert_eq!(flagged(&row, &config), expected);
    }
}
