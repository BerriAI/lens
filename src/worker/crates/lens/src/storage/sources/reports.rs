use std::{borrow::Cow, collections::BTreeMap};

use lens_contract::{
    investigations::Scope,
    worker::{Execution, ExecutionSource, Sample},
};
use litellm_storage_clickhouse::Query;
use litellm_traces_clickhouse::query::lens::{LensSample, LensSampleParams, LensSampleRow};
use serde::{Deserialize, Deserializer, Serialize};

use super::{SampleRequest, SourceReader, sample_page};
use crate::Error;

const AGENTS: &str =
    "(empty({agents:Array(String)}) OR hasAny(agent_names, {agents:Array(String)}))";

#[derive(Serialize)]
struct Parameters {
    #[serde(flatten)]
    scope: LensSampleParams,
    agents: Vec<String>,
    #[serde(flatten)]
    signal: super::saved_signal::SignalSelection,
}

fn query(output: &str) -> Cow<'static, str> {
    let selection = format!(
        "SELECT * FROM sample_candidates WHERE {{signal_id:String}} = '' AND {AGENTS} \
         UNION ALL \
         SELECT * EXCEPT(signal_snapshot) FROM ({}) WHERE {{signal_id:String}} != '' AND {AGENTS}",
        super::saved_signal::SIGNAL_SAMPLE_SQL
    );
    Cow::Owned(LensSample::selection_sql(&selection, output))
}

struct ReportSample;

impl Query for ReportSample {
    type Params = Parameters;
    type Row = LensSampleRow;

    const SQL: &'static str = LensSample::PAGE;

    fn sql() -> Cow<'static, str> {
        query(Self::SQL)
    }
}

struct Metrics;

impl Query for Metrics {
    type Params = Parameters;
    type Row = ReportMetrics;

    const SQL: &'static str = include_str!("report_metrics.sql");

    fn sql() -> Cow<'static, str> {
        query(Self::SQL)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(crate) struct ReportMetrics {
    #[serde(deserialize_with = "integer")]
    pub traces: u64,
    #[serde(deserialize_with = "integer")]
    pub traces_with_root: u64,
    #[serde(deserialize_with = "integer")]
    pub model_spans: u64,
    #[serde(deserialize_with = "integer")]
    pub model_spans_with_tokens: u64,
    #[serde(deserialize_with = "integer")]
    pub tool_calls: u64,
    #[serde(deserialize_with = "integer")]
    pub tool_failures: u64,
    #[serde(deserialize_with = "integer")]
    pub tool_retry_candidates: u64,
    #[serde(deserialize_with = "integer")]
    pub input_tokens: u64,
    #[serde(deserialize_with = "integer")]
    pub output_tokens: u64,
    #[serde(deserialize_with = "integer")]
    pub prompt_cache_input_tokens: u64,
    #[serde(deserialize_with = "integer")]
    pub prompt_cache_read_tokens: u64,
    #[serde(deserialize_with = "integer")]
    pub prompt_cache_write_tokens: u64,
    pub recorded_spend_usd: Option<f64>,
    #[serde(deserialize_with = "integer")]
    pub traces_with_spend: u64,
    pub workstreams: Vec<Workstream>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Workstream {
    pub name: String,
    #[serde(deserialize_with = "integer")]
    pub traces: u64,
    #[serde(deserialize_with = "integer")]
    pub tokens: u64,
    pub spend: Option<f64>,
}

fn integer<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Integer {
        Value(u64),
        String(String),
    }

    match Integer::deserialize(deserializer)? {
        Integer::Value(value) => Ok(value),
        Integer::String(value) => value.parse().map_err(serde::de::Error::custom),
    }
}

impl SourceReader {
    pub(crate) async fn report_query(
        &self,
        scope: &Scope,
        executions: &[Execution],
        sql: &str,
    ) -> Result<serde_json::Value, Error> {
        self.0.require_storage()?;
        if executions.is_empty()
            || executions
                .iter()
                .any(|execution| execution.source != ExecutionSource::Traces)
        {
            return Err(Error::InvalidRequest);
        }
        let storage = &self.0.storage;
        let _permit = storage.query_readers.acquire()?;
        let references = executions
            .iter()
            .map(|execution| execution.trace_ref.clone())
            .collect::<Vec<_>>();
        let connection = storage
            .query_readers
            .connection_for_traces(&storage.client, scope, &references, &storage.query_secret)
            .await?;
        let body = litellm_storage_clickhouse::execute_read_with_limits(
            &storage.client,
            &connection,
            sql,
            &BTreeMap::new(),
            litellm_traces_clickhouse::REPORT_QUERY_LIMITS,
        )
        .await?;
        serde_json::from_str(&body).map_err(|_| Error::Unavailable)
    }

    pub(crate) async fn report_data(
        &self,
        scope: &Scope,
        request: SampleRequest<'_>,
        agents: &[String],
    ) -> Result<(ReportMetrics, Sample), Error> {
        let signal = match &request.selection.signal_id {
            Some(id) => self
                .signal_selection(id)
                .await?
                .ok_or(Error::InvalidRequest)?,
            None => super::saved_signal::SignalSelection::default(),
        };
        let parameters = Parameters {
            scope: self.sample_parameters(scope, &request).await?,
            agents: agents.to_vec(),
            signal,
        };
        let (metrics, rows) = tokio::try_join!(
            self.read::<Metrics>(&parameters),
            self.read::<ReportSample>(&parameters),
        )?;
        let metrics = metrics.into_iter().next().ok_or(Error::Unavailable)?;
        let sample = sample_page(rows, &request)?;
        Ok((metrics, sample))
    }
}
