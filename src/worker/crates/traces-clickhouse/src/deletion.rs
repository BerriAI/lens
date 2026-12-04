use crate::{Connection, Error, Parameter};
use litellm_http::Client;
use litellm_storage_clickhouse::{execute_parameterized_statement, execute_read};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, time::Duration};

#[derive(Clone)]
pub struct Deletions {
    pub client: Client,
    pub connection: Connection,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq)]
pub struct Preview {
    pub id: String,
    pub service: String,
    pub cutoff_ms: i64,
    pub count: u64,
}

pub enum Progress {
    NextStep(usize),
    ClearedAt(i64),
}

const TRACE_TABLES: &[&str] = &[
    "otel_traces",
    "agent_traces_by_key",
    "lens_trace_summaries",
    "lens_feedback",
    "lens_task_profiles",
    "lens_task_profile_assignments",
    "lens_task_profile_assignments_monthly",
    "lens_company_work",
];

fn target_predicate(table: &str) -> &'static str {
    if table == "lens_company_work" {
        "TraceRef IN (SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) FROM lens_trace_deletion_targets WHERE JobId={job:UUID})"
    } else {
        "(TeamId, ApiKeyHash, TraceId) IN (SELECT TeamId, ApiKeyHash, TraceId FROM lens_trace_deletion_targets WHERE JobId={job:UUID})"
    }
}

impl Deletions {
    async fn write(&self, sql: &str, parameters: &[(&str, Parameter)]) -> Result<(), Error> {
        Ok(execute_parameterized_statement(
            &self.client,
            &self.connection,
            sql,
            parameters,
            Duration::from_secs(120),
        )
        .await?)
    }

    pub async fn services(&self) -> Result<Vec<String>, Error> {
        #[derive(Deserialize)]
        struct Service {
            service: String,
        }
        #[derive(Deserialize)]
        struct Rows {
            data: Vec<Service>,
        }
        let json = execute_read(&self.client, &self.connection,
            "SELECT DISTINCT ServiceName AS service FROM agent_traces_by_key WHERE ServiceName != '' ORDER BY service LIMIT 500",
            &BTreeMap::new()).await?;
        Ok(serde_json::from_str::<Rows>(&json)
            .map_err(|_| Error::InvalidResponse)?
            .data
            .into_iter()
            .map(|row| row.service)
            .collect())
    }

    pub async fn preview(
        &self,
        id: String,
        service: String,
        cutoff_ms: i64,
    ) -> Result<Preview, Error> {
        self.write(
            include_str!("../query/trace_deletion_preview.sql"),
            &[
                ("job", Parameter::Text(id.clone())),
                ("cutoff", Parameter::Integer(cutoff_ms)),
                ("service", Parameter::Text(service.clone())),
            ],
        )
        .await?;
        Ok(self.lookup(&id, false).await?.unwrap_or(Preview {
            id,
            service,
            cutoff_ms,
            count: 0,
        }))
    }

    pub async fn lookup(&self, id: &str, active: bool) -> Result<Option<Preview>, Error> {
        #[derive(Deserialize)]
        struct Rows {
            data: Vec<Preview>,
        }
        let table = if active {
            "lens_trace_deletion_targets"
        } else {
            "lens_trace_deletion_previews"
        };
        let params = BTreeMap::from([
            ("job".into(), Parameter::Text(id.into())),
            ("table".into(), Parameter::Text(table.into())),
        ]);
        let json = execute_read(&self.client, &self.connection,
            "SELECT toString(JobId) AS id, Service AS service, CutoffMs AS cutoff_ms, count() AS count FROM {table:Identifier} WHERE JobId={job:UUID} GROUP BY JobId, Service, CutoffMs SETTINGS output_format_json_quote_64bit_integers=0", &params).await?;
        Ok(serde_json::from_str::<Rows>(&json)
            .map_err(|_| Error::InvalidResponse)?
            .data
            .into_iter()
            .next())
    }

    async fn preserve(&self, preview: &Preview) -> Result<(), Error> {
        if self.lookup(&preview.id, true).await?.as_ref() != Some(preview) {
            self.write("ALTER TABLE lens_trace_deletion_previews MOVE PARTITION {job:UUID} TO TABLE lens_trace_deletion_targets",
                &[("job", Parameter::Text(preview.id.clone()))]).await?;
        }
        if self.lookup(&preview.id, true).await?.as_ref() != Some(preview) {
            return Err(Error::InvalidResponse);
        }
        Ok(())
    }

    pub async fn advance(&self, preview: &Preview, step: usize) -> Result<Progress, Error> {
        if step == 0 {
            self.preserve(preview).await?;
            return Ok(Progress::NextStep(1));
        }
        let Some(table) = TRACE_TABLES.get(step - 1) else {
            return self.verify(&preview.id).await;
        };
        let predicate = target_predicate(table);
        self.write(&format!("ALTER TABLE {{table:Identifier}} DELETE WHERE {predicate} SETTINGS mutations_sync=2"),
            &[("job", Parameter::Text(preview.id.clone())), ("table", Parameter::Text((*table).into()))]).await?;
        Ok(Progress::NextStep(step + 1))
    }

    async fn verify(&self, id: &str) -> Result<Progress, Error> {
        #[derive(Deserialize)]
        struct Check {
            next_step: Option<usize>,
            checked_at_ms: i64,
        }
        #[derive(Deserialize)]
        struct Rows {
            data: [Check; 1],
        }
        let checks = TRACE_TABLES
            .iter()
            .enumerate()
            .map(|(index, table)| {
                let step = index + 1;
                let predicate = target_predicate(table);
                format!("(SELECT {step} AS step FROM {table} WHERE {predicate} LIMIT 1)")
            })
            .collect::<Vec<_>>()
            .join(" UNION ALL ");
        let sql = format!(
            "SELECT minOrNull(step) AS next_step, toUnixTimestamp64Milli(now64(3)) AS checked_at_ms
             FROM ({checks}) SETTINGS output_format_json_quote_64bit_integers=0"
        );
        let params = BTreeMap::from([("job".into(), Parameter::Text(id.into()))]);
        let json = execute_read(&self.client, &self.connection, &sql, &params).await?;
        let [check] = serde_json::from_str::<Rows>(&json)
            .map_err(|_| Error::InvalidResponse)?
            .data;
        Ok(match check.next_step {
            Some(step) => Progress::NextStep(step),
            None => Progress::ClearedAt(check.checked_at_ms),
        })
    }

    pub async fn release(&self, id: &str) -> Result<(), Error> {
        self.write(
            "ALTER TABLE lens_trace_deletion_targets DROP PARTITION {job:UUID}",
            &[("job", Parameter::Text(id.into()))],
        )
        .await
    }
}
