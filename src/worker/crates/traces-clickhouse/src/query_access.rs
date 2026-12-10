use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Duration,
};

use hmac::{Hmac, Mac};
use lens_contract::investigations::Scope;
use litellm_http::Client;
use litellm_storage_clickhouse::{
    ADHOC_QUERY_LIMITS, Parameter, ReadLimits, execute_read_with_limits,
};
use litellm_traces::QueryScope;
use moka::future::Cache;
use strum::IntoEnumIterator;

use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::{Connection, Error, TraceTable};

const MIB: u64 = 1024 * 1024;
const EVAL_TRACES: &str = "lens_eval_traces";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct ReaderLimits {
    pub result_rows: u64,
    pub result_bytes: u64,
    pub memory_bytes: u64,
    pub execution_seconds: u64,
}

impl ReaderLimits {
    pub fn memory_mib(&self) -> u64 {
        self.memory_bytes / MIB
    }
}

pub(crate) const READER_LIMITS: ReaderLimits = ReaderLimits {
    result_rows: ADHOC_QUERY_LIMITS.result_rows,
    result_bytes: ADHOC_QUERY_LIMITS.response_bytes as u64,
    memory_bytes: 256 * MIB,
    execution_seconds: ADHOC_QUERY_LIMITS.execution_seconds,
};

pub const REPORT_QUERY_LIMITS: ReadLimits = ReadLimits {
    result_rows: 1000,
    response_bytes: MIB as usize,
    execution_seconds: 10,
};

#[derive(Clone)]
pub struct QueryReaders {
    writer: Connection,
    database: String,
    readers: Cache<String, Connection>,
    slots: Arc<Semaphore>,
}

impl QueryReaders {
    pub fn new(writer: Connection, database: String) -> Self {
        Self {
            writer,
            database,
            readers: Cache::builder().max_capacity(1024).build(),
            slots: Arc::new(Semaphore::new(8)),
        }
    }

    pub fn acquire(&self) -> Result<OwnedSemaphorePermit, Error> {
        self.slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| Error::Busy)
    }

    pub async fn connection(
        &self,
        client: &Client,
        scope: &QueryScope,
        secret: &str,
    ) -> Result<Connection, Error> {
        scope.validate().map_err(|_| Error::InvalidScope)?;
        if secret.is_empty() {
            return Err(Error::MissingSecret);
        }
        let identity = serde_json::to_vec(&("litellm_trace_reader_v1", &self.database, scope))
            .map_err(|_| Error::InvalidScope)?;
        let user = format!("litellm_traces_{:x}", Sha256::digest(&identity));
        let password = credential(secret, b"password", &identity)?;
        self.readers
            .try_get_with(
                user.clone(),
                self.provision(client, scope, &user, &password),
            )
            .await
            .map_err(Error::Cached)
    }

    pub async fn connection_for_traces(
        &self,
        client: &Client,
        scope: &Scope,
        trace_refs: &[String],
        secret: &str,
    ) -> Result<Connection, Error> {
        if trace_refs.is_empty()
            || trace_refs
                .iter()
                .any(|value| value.len() != 64 || !value.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            return Err(Error::InvalidScope);
        }
        if secret.is_empty() {
            return Err(Error::MissingSecret);
        }
        let mut trace_refs: Vec<_> = trace_refs
            .iter()
            .map(|value| value.to_ascii_uppercase())
            .collect();
        trace_refs.sort_unstable();
        trace_refs.dedup();
        self.validate_database()?;
        let exclusions = execute_read_with_limits(
            client,
            &self.writer,
            &format!("SELECT hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) AS trace_ref \
                FROM `{}`.lens_eval_traces WHERE trace_ref IN {{references:Array(String)}} GROUP BY trace_ref", self.database),
            &BTreeMap::from([("references".into(), Parameter::Strings(trace_refs.clone()))]),
            REPORT_QUERY_LIMITS,
        ).await?;
        let exclusions: serde_json::Value =
            serde_json::from_str(&exclusions).map_err(|_| Error::InvalidResponse)?;
        let excluded = exclusions["data"]
            .as_array()
            .ok_or(Error::InvalidResponse)?
            .iter()
            .map(|row| row["trace_ref"].as_str().ok_or(Error::InvalidResponse))
            .collect::<Result<BTreeSet<_>, _>>()?;
        trace_refs.retain(|reference| !excluded.contains(reference.as_str()));
        let identity = serde_json::to_vec(&(
            "litellm_report_reader_v1",
            &self.database,
            scope,
            &trace_refs,
        ))
        .map_err(|_| Error::InvalidScope)?;
        let user = format!("litellm_reports_{:x}", Sha256::digest(&identity));
        let password = credential(secret, b"password", &identity)?;
        self.readers
            .try_get_with(
                user.clone(),
                self.provision_report(client, scope, &trace_refs, &user, &password),
            )
            .await
            .map_err(Error::Cached)
    }

    async fn provision_report(
        &self,
        client: &Client,
        scope: &Scope,
        trace_refs: &[String],
        user: &str,
        password: &str,
    ) -> Result<Connection, Error> {
        self.prepare_reader(
            client,
            user,
            password,
            ReaderLimits {
                result_rows: REPORT_QUERY_LIMITS.result_rows,
                result_bytes: REPORT_QUERY_LIMITS.response_bytes as u64,
                execution_seconds: REPORT_QUERY_LIMITS.execution_seconds,
                ..READER_LIMITS
            },
        )
        .await?;
        let database = &self.database;
        let predicate = report_predicate(scope, trace_refs);
        for table in [TraceTable::OtelTraces, TraceTable::OtelLogs] {
            let table: &str = table.into();
            for (suffix, restrictive, filter) in [
                ("allow", "", "1"),
                ("scope", "AS RESTRICTIVE", predicate.as_str()),
            ] {
                self.execute(
                    client,
                    format!(
                        "CREATE ROW POLICY IF NOT EXISTS {user}_{suffix} ON `{database}`.{table} \
                     {restrictive} USING {filter} TO {user}"
                    ),
                )
                .await?;
            }
            self.execute(
                client,
                format!("GRANT SELECT ON `{database}`.{table} TO {user}"),
            )
            .await?;
        }
        Connection::configured_reader(
            &self.writer.url()[..url::Position::AfterPath],
            database,
            user,
            password,
        )
        .map_err(Error::Storage)
    }

    async fn provision(
        &self,
        client: &Client,
        scope: &QueryScope,
        user: &str,
        password: &str,
    ) -> Result<Connection, Error> {
        self.prepare_reader(client, user, password, READER_LIMITS)
            .await?;
        let database = &self.database;
        let policies = TraceTable::iter()
            .map(|table| (<&str>::from(table), predicate(scope, table)))
            .chain([
                (EVAL_TRACES, eval_predicate(scope)),
                (
                    crate::cost_rows::TABLE,
                    predicate(scope, TraceTable::SpendLogs),
                ),
            ]);
        for (table, predicate) in policies {
            self.execute(
                client,
                format!(
                    "CREATE ROW POLICY IF NOT EXISTS {user}_allow ON `{database}`.{table} \
                 USING 1 TO {user}"
                ),
            )
            .await?;
            self.execute(
                client,
                format!(
                    "CREATE ROW POLICY IF NOT EXISTS {user}_scope ON `{database}`.{table} \
                 AS RESTRICTIVE USING {predicate} TO {user}"
                ),
            )
            .await?;
            self.execute(
                client,
                format!("GRANT SELECT ON `{database}`.{table} TO {user}"),
            )
            .await?;
        }
        let exclusions = TraceTable::iter()
            .map(|table| (<&str>::from(table), eval_exclusion(database, table)))
            .chain([(
                crate::cost_rows::TABLE,
                eval_exclusion(database, TraceTable::SpendLogs),
            )]);
        for (table, exclusion) in exclusions {
            self.execute(
                client,
                format!(
                    "CREATE ROW POLICY IF NOT EXISTS {user}_eval ON `{database}`.{table} \
                 AS RESTRICTIVE USING {exclusion} TO {user}"
                ),
            )
            .await?;
        }
        Connection::configured_reader(
            &self.writer.url()[..url::Position::AfterPath],
            database,
            user,
            password,
        )
        .map_err(Error::Storage)
    }

    async fn prepare_reader(
        &self,
        client: &Client,
        user: &str,
        password: &str,
        limits: ReaderLimits,
    ) -> Result<(), Error> {
        self.validate_database()?;
        let password_hash = format!("{:x}", Sha256::digest(password));
        let ReaderLimits {
            result_rows,
            result_bytes,
            memory_bytes,
            execution_seconds,
        } = limits;
        let settings = format!(
            "readonly = 1 CONST, default_format = 'JSON' CONST, \
             max_execution_time = {execution_seconds} CONST, \
             max_result_rows = {result_rows} CONST, max_result_bytes = {result_bytes} CONST, \
             result_overflow_mode = 'throw' CONST, max_memory_usage = {memory_bytes} CONST, \
             max_threads = 2 CONST, max_concurrent_queries_for_user = 8 CONST"
        );
        self.execute(
            client,
            format!("CREATE USER IF NOT EXISTS {user} IDENTIFIED WITH sha256_hash BY '{password_hash}' SETTINGS {settings}"),
        )
        .await?;
        self.execute(
            client,
            format!("ALTER USER {user} IDENTIFIED WITH sha256_hash BY '{password_hash}' SETTINGS {settings}"),
        )
        .await?;
        self.execute(
            client,
            format!("CREATE ROW POLICY IF NOT EXISTS {user}_visible_calls ON `{}`.otel_traces AS RESTRICTIVE USING NOT IsLensInternalCall TO {user}", self.database),
        ).await
    }

    fn validate_database(&self) -> Result<(), Error> {
        let database = &self.database;
        if database.is_empty()
            || !database
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || c == b'_')
        {
            return Err(Error::InvalidScope);
        }
        Ok(())
    }

    async fn execute(&self, client: &Client, sql: String) -> Result<(), Error> {
        let response = client
            .post(self.writer.url().clone())
            .timeout(Duration::from_secs(15))
            .body(sql)
            .send()
            .await
            .map_err(|_| Error::ProvisionTransport)?;
        if !response.status().is_success() {
            return Err(Error::ProvisionFailed(response.status().as_u16()));
        }
        Ok(())
    }
}

fn report_predicate(scope: &Scope, trace_refs: &[String]) -> String {
    if trace_refs.is_empty() {
        return "0".into();
    }
    let team = if scope.all_teams {
        "1".into()
    } else {
        format!("TeamId = {}", literal(&scope.team_id))
    };
    let key = if scope.api_key_hash.is_empty() {
        "1".into()
    } else {
        format!("ApiKeyHash = {}", literal(&scope.api_key_hash))
    };
    let references = trace_refs
        .iter()
        .map(|value| literal(value))
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "({team}) AND ({key}) AND hex(SHA256(concat(TeamId, char(0), ApiKeyHash, char(0), TraceId))) IN ({references})"
    )
}

fn predicate(scope: &QueryScope, table: TraceTable) -> String {
    let team = match table {
        TraceTable::OtelTraces
        | TraceTable::OtelLogs
        | TraceTable::AgentTracesByKey
        | TraceTable::LensTaskProfiles => "TeamId",
        TraceTable::SpendLogs => "team_id",
    };
    scoped(scope, team, |owner| match table {
        TraceTable::OtelTraces | TraceTable::OtelLogs => format!("UserId = {owner}"),
        TraceTable::AgentTracesByKey | TraceTable::LensTaskProfiles => {
            format!("UserIds = [{owner}]")
        }
        TraceTable::SpendLogs => format!("user = {owner}"),
    })
}

fn eval_predicate(scope: &QueryScope) -> String {
    scoped(scope, "TeamId", |owner| format!("has(UserIds, {owner})"))
}

fn scoped(scope: &QueryScope, team: &str, user_clause: impl Fn(&str) -> String) -> String {
    match scope {
        QueryScope::All => "1".to_owned(),
        QueryScope::Owned { user_id, team_ids } => {
            let owner = literal(user_id);
            let user_clause = user_clause(&owner);
            let teams = team_ids
                .iter()
                .map(|value| literal(value))
                .collect::<Vec<_>>()
                .join(", ");
            let team_clause = if team_ids.is_empty() {
                "0".to_owned()
            } else {
                format!("{team} IN ({teams})")
            };
            format!("({owner} != '' AND {user_clause}) OR ({team_clause})")
        }
    }
}

fn eval_exclusion(database: &str, table: TraceTable) -> String {
    let source = format!("`{database}`.{EVAL_TRACES}");
    match table {
        TraceTable::OtelTraces
        | TraceTable::OtelLogs
        | TraceTable::AgentTracesByKey
        | TraceTable::LensTaskProfiles => format!(
            "(TeamId, ApiKeyHash, TraceId) NOT IN (SELECT TeamId, ApiKeyHash, TraceId FROM {source})"
        ),
        TraceTable::SpendLogs => format!(
            "(team_id, api_key, response_id) NOT IN \
             (SELECT TeamId, ApiKeyHash, arrayJoin(RequestIds) FROM {source})"
        ),
    }
}

fn credential(secret: &str, purpose: &[u8], identity: &[u8]) -> Result<String, Error> {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(secret.as_bytes()).map_err(|_| Error::MissingSecret)?;
    mac.update(purpose);
    mac.update(identity);
    Ok(format!("{:x}", mac.finalize().into_bytes()))
}

fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[rstest]
    #[case::otel(TraceTable::OtelTraces, "TeamId", "UserId = ''")]
    #[case::logs(TraceTable::OtelLogs, "TeamId", "UserId = ''")]
    #[case::agent(TraceTable::AgentTracesByKey, "TeamId", "UserIds = ['']")]
    #[case::profiles(TraceTable::LensTaskProfiles, "TeamId", "UserIds = ['']")]
    #[case::spend(TraceTable::SpendLogs, "team_id", "user = ''")]
    fn predicates_preserve_scope_and_escape_values(
        #[case] table: TraceTable,
        #[case] team: &str,
        #[case] user: &str,
    ) {
        assert_eq!(predicate(&QueryScope::All, table), "1");
        assert_eq!(
            predicate(
                &QueryScope::Owned {
                    user_id: String::new(),
                    team_ids: vec!["team'\\".into()]
                },
                table
            ),
            format!("('' != '' AND {user}) OR ({team} IN ('team\\'\\\\'))")
        );
    }
}
