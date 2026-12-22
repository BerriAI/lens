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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<Activity>,
}

#[derive(Debug, Deserialize, Serialize, Clone, PartialEq)]
pub struct Activity {
    pub usage_records: u64,
    pub log_records: u64,
}

pub enum Progress {
    NextStep(usize),
    Deleting { parts_left: u64, failure: String },
    WaitingForSpanMutation,
    ClearedAt(i64),
}

pub const TRACE_SPAN_STEP: usize = 1;

const TRACE_TABLES: &[(&str, &str)] = &[
    ("otel_traces", "Deleting trace spans"),
    ("agent_traces_by_key", "Deleting trace index"),
    ("lens_trace_summaries", "Deleting trace summaries"),
    ("lens_feedback", "Deleting feedback"),
    ("lens_task_profiles", "Deleting task profiles"),
    (
        "lens_task_profile_assignments",
        "Deleting task profile assignments",
    ),
    (
        "lens_task_profile_assignments_monthly",
        "Deleting monthly task profile assignments",
    ),
    ("lens_company_work", "Deleting company work"),
    ("lens_outcome_links", "Deleting outcome links"),
];

const ACTIVITY_TABLES: &[(&str, &str)] = &[
    ("spend_logs", "Deleting usage records"),
    ("lens_call_costs", "Deleting call costs"),
    ("otel_logs", "Deleting logs"),
    ("lens_task_clusters", "Deleting task clusters"),
    ("lens_company_usage_rows", "Deleting usage rows"),
    ("lens_company_usage_stage", "Deleting usage staging"),
    ("lens_company_usage", "Deleting usage rollups"),
];

fn table_entries(preview: &Preview) -> impl Iterator<Item = (&'static str, &'static str)> {
    TRACE_TABLES
        .iter()
        .chain(if preview.activity.is_some() {
            ACTIVITY_TABLES
        } else {
            &[]
        })
        .copied()
}

fn tables(preview: &Preview) -> impl Iterator<Item = &'static str> {
    table_entries(preview).map(|(table, _)| table)
}

pub fn table_count(preview: &Preview) -> usize {
    table_entries(preview).count()
}

pub fn total_steps(preview: &Preview) -> usize {
    table_count(preview) + 2
}

pub fn step_label(preview: &Preview, step: usize) -> &'static str {
    if step == 0 {
        return "Preparing deletion";
    }
    table_entries(preview)
        .nth(step - 1)
        .map(|(_, label)| label)
        .unwrap_or("Verifying deletion")
}

fn target_predicate(table: &str) -> &'static str {
    match table {
        "spend_logs" | "lens_call_costs" | "otel_logs" => "EngineReceivedMs <= {cutoff:Int64}",
        "lens_task_clusters" => "UpdatedAt <= fromUnixTimestamp64Milli({cutoff:Int64})",
        "lens_company_usage" | "lens_company_usage_rows" | "lens_company_usage_stage" => "1",
        "lens_company_work" | "lens_outcome_links" => {
            "TraceRef IN (SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) FROM lens_trace_deletion_targets WHERE JobId={job:UUID})"
        }
        _ => {
            "(TeamId, ApiKeyHash, TraceId) IN (SELECT TeamId, ApiKeyHash, TraceId FROM lens_trace_deletion_targets WHERE JobId={job:UUID})"
        }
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
        activity: bool,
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
        if activity {
            self.write(
                "INSERT INTO lens_activity_deletion_previews SELECT {job:UUID}, {cutoff:Int64},
                 (SELECT count() FROM lens_trace_deletion_previews WHERE JobId={job:UUID}),
                 (SELECT count() FROM spend_logs WHERE EngineReceivedMs <= {cutoff:Int64}),
                 (SELECT count() FROM otel_logs WHERE EngineReceivedMs <= {cutoff:Int64})",
                &[
                    ("job", Parameter::Text(id.clone())),
                    ("cutoff", Parameter::Integer(cutoff_ms)),
                ],
            )
            .await?;
        }
        Ok(self.preview_by_id(&id).await?.unwrap_or(Preview {
            id,
            service,
            cutoff_ms,
            count: 0,
            activity: None,
        }))
    }

    pub async fn preview_by_id(&self, id: &str) -> Result<Option<Preview>, Error> {
        #[derive(Deserialize)]
        struct Row {
            cutoff_ms: i64,
            count: u64,
            usage_records: u64,
            log_records: u64,
        }
        #[derive(Deserialize)]
        struct Rows {
            data: Vec<Row>,
        }
        let sql = "SELECT CutoffMs AS cutoff_ms, Traces AS count, SpendRows AS usage_records, LogRows AS log_records
                   FROM lens_activity_deletion_previews WHERE JobId={job:UUID} SETTINGS output_format_json_quote_64bit_integers=0";
        let json = execute_read(
            &self.client,
            &self.connection,
            sql,
            &BTreeMap::from([("job".into(), Parameter::Text(id.into()))]),
        )
        .await?;
        if let Some(row) = serde_json::from_str::<Rows>(&json)
            .map_err(|_| Error::InvalidResponse)?
            .data
            .into_iter()
            .next()
        {
            return Ok(Some(Preview {
                id: id.into(),
                service: String::new(),
                cutoff_ms: row.cutoff_ms,
                count: row.count,
                activity: Some(Activity {
                    usage_records: row.usage_records,
                    log_records: row.log_records,
                }),
            }));
        }
        self.lookup(id, false).await
    }

    async fn lookup(&self, id: &str, active: bool) -> Result<Option<Preview>, Error> {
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
        if preview.count == 0 {
            return Ok(());
        }
        let traces = Preview {
            activity: None,
            ..preview.clone()
        };
        if self.lookup(&preview.id, true).await?.as_ref() != Some(&traces) {
            self.write("ALTER TABLE lens_trace_deletion_previews MOVE PARTITION {job:UUID} TO TABLE lens_trace_deletion_targets",
                &[("job", Parameter::Text(preview.id.clone()))]).await?;
        }
        if self.lookup(&preview.id, true).await?.as_ref() != Some(&traces) {
            return Err(Error::InvalidResponse);
        }
        Ok(())
    }

    pub async fn recover_spans(&self, preview: &Preview) -> Result<Progress, Error> {
        #[derive(Deserialize)]
        struct Matches {
            data: Vec<serde::de::IgnoredAny>,
        }
        let predicate = target_predicate("otel_traces");
        let location = "(_partition_id, _block_number, _block_offset)";
        let overlap = format!(
            "EXISTS (SELECT 1 FROM otel_traces WHERE NOT ({predicate}) AND {location} IN
             (SELECT {location} FROM otel_traces WHERE {predicate}))"
        );
        self.write(
            &format!(
                "DELETE FROM otel_traces WHERE {predicate} AND NOT {overlap}
                 SETTINGS lightweight_delete_mode='lightweight_update_force',
                          enable_shared_storage_snapshot_in_query=1, set_overflow_mode='throw'"
            ),
            &[("job", Parameter::Text(preview.id.clone()))],
        )
        .await?;
        let result = execute_read(
            &self.client,
            &self.connection,
            &format!("SELECT 1 FROM otel_traces WHERE {predicate} LIMIT 1"),
            &BTreeMap::from([("job".into(), Parameter::Text(preview.id.clone()))]),
        )
        .await?;
        let matches: Matches = serde_json::from_str(&result).map_err(|_| Error::InvalidResponse)?;
        Ok(if matches.data.is_empty() {
            Progress::NextStep(TRACE_SPAN_STEP + 1)
        } else {
            Progress::WaitingForSpanMutation
        })
    }

    pub async fn advance(
        &self,
        preview: &Preview,
        step: usize,
        submitted: bool,
    ) -> Result<Progress, Error> {
        if step == 0 {
            self.preserve(preview).await?;
            return Ok(Progress::NextStep(1));
        }
        let Some(table) = tables(preview).nth(step - 1) else {
            return self.verify(preview).await;
        };
        let predicate = target_predicate(table);
        let parameters = [
            ("job", Parameter::Text(preview.id.clone())),
            ("cutoff", Parameter::Integer(preview.cutoff_ms)),
            ("table", Parameter::Text(table.into())),
        ];
        if predicate == "1" {
            self.write("TRUNCATE TABLE {table:Identifier} SYNC", &parameters)
                .await?;
            return Ok(Progress::NextStep(step + 1));
        }
        let marker = if predicate.contains("{job:") {
            preview.id.clone()
        } else {
            preview.cutoff_ms.to_string()
        };
        if let Some(deleting) = self.unfinished_mutations(table, &marker).await? {
            return Ok(deleting);
        }
        if submitted {
            return Ok(Progress::NextStep(step + 1));
        }
        self.write(
            &format!("ALTER TABLE {{table:Identifier}} DELETE WHERE {predicate}"),
            &parameters,
        )
        .await?;
        Ok(self
            .unfinished_mutations(table, &marker)
            .await?
            .unwrap_or(Progress::Deleting {
                parts_left: 0,
                failure: String::new(),
            }))
    }

    async fn unfinished_mutations(
        &self,
        table: &str,
        marker: &str,
    ) -> Result<Option<Progress>, Error> {
        #[derive(Deserialize)]
        struct Row {
            mutations: u64,
            parts_left: u64,
            failure: String,
        }
        #[derive(Deserialize)]
        struct Rows {
            data: [Row; 1],
        }
        let params = BTreeMap::from([
            ("table".into(), Parameter::Text(table.into())),
            ("marker".into(), Parameter::Text(marker.into())),
        ]);
        let sql =
            "SELECT count() AS mutations, toUInt64(sum(greatest(parts_to_do, 0))) AS parts_left,
                          anyIf(latest_fail_reason, latest_fail_reason != '') AS failure
                   FROM system.mutations
                   WHERE database = currentDatabase() AND table = {table:String} AND NOT is_done
                     AND position(command, {marker:String}) > 0
                   SETTINGS output_format_json_quote_64bit_integers=0";
        let json = execute_read(&self.client, &self.connection, sql, &params).await?;
        let [row] = serde_json::from_str::<Rows>(&json)
            .map_err(|_| Error::InvalidResponse)?
            .data;
        Ok((row.mutations > 0).then_some(Progress::Deleting {
            parts_left: row.parts_left,
            failure: row.failure,
        }))
    }

    async fn verify(&self, preview: &Preview) -> Result<Progress, Error> {
        #[derive(Deserialize)]
        struct Check {
            next_step: Option<usize>,
            checked_at_ms: i64,
        }
        #[derive(Deserialize)]
        struct Rows {
            data: [Check; 1],
        }
        let checks = tables(preview)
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
        let params = BTreeMap::from([
            ("job".into(), Parameter::Text(preview.id.clone())),
            ("cutoff".into(), Parameter::Integer(preview.cutoff_ms)),
        ]);
        let json = execute_read(&self.client, &self.connection, &sql, &params).await?;
        let [check] = serde_json::from_str::<Rows>(&json)
            .map_err(|_| Error::InvalidResponse)?
            .data;
        Ok(match check.next_step {
            Some(step) => Progress::NextStep(step),
            None => Progress::ClearedAt(check.checked_at_ms),
        })
    }

    pub async fn selected_sample(&self, id: &str, sample: &[String]) -> Result<Vec<String>, Error> {
        #[derive(Deserialize)]
        struct Row {
            reference: String,
        }
        #[derive(Deserialize)]
        struct Rows {
            data: Vec<Row>,
        }
        let params = BTreeMap::from([
            ("job".into(), Parameter::Text(id.into())),
            ("sample".into(), Parameter::Strings(sample.to_vec())),
        ]);
        let sql = "SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS reference
                   FROM lens_trace_deletion_targets WHERE JobId={job:UUID} AND reference IN {sample:Array(String)}";
        let json = execute_read(&self.client, &self.connection, sql, &params).await?;
        Ok(serde_json::from_str::<Rows>(&json)
            .map_err(|_| Error::InvalidResponse)?
            .data
            .into_iter()
            .map(|row| row.reference)
            .collect())
    }

    pub async fn release(&self, preview: &Preview) -> Result<(), Error> {
        if preview.count == 0 {
            return Ok(());
        }
        self.write(
            "ALTER TABLE lens_trace_deletion_targets DROP PARTITION {job:UUID}",
            &[("job", Parameter::Text(preview.id.clone()))],
        )
        .await
    }
}
