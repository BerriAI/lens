use crate::State;
use litellm_storage_clickhouse::{Error, Query, ReadLimits, fetch};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc, time::Duration};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub(crate) struct Memory {
    tracked_bytes: u64,
    resident_bytes: u64,
    merge_bytes: u64,
    limit_bytes: u64,
    cgroup_limit_bytes: u64,
    host_available_bytes: u64,
    dynamic_limit_configured: bool,
}

impl Query for Memory {
    type Params = BTreeMap<String, String>;
    type Row = Self;
    const READ_LIMITS: ReadLimits = ReadLimits {
        result_rows: 1,
        response_bytes: 8192,
        execution_seconds: 2,
    };
    const SQL: &'static str = include_str!("capacity.sql");
}

#[derive(Deserialize)]
struct ActiveQueries {
    query_bytes: u64,
    largest_query_bytes: u64,
    largest_query_hash: String,
}

impl Query for ActiveQueries {
    type Params = BTreeMap<String, String>;
    type Row = Self;
    const READ_LIMITS: ReadLimits = Memory::READ_LIMITS;
    const SQL: &'static str = "SELECT toUInt64(sum(greatest(memory_usage, 0))) AS query_bytes,
        toUInt64(max(greatest(memory_usage, 0))) AS largest_query_bytes,
        if(count() = 0, '', hex(argMax(normalized_query_hash, memory_usage))) AS largest_query_hash
        FROM system.processes WHERE query_id != currentQueryID()
        SETTINGS output_format_json_quote_64bit_integers = 0";
}

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    #[default]
    Starting,
    Healthy,
    Warning,
    MemoryLimited,
    Unavailable,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub(crate) struct Capacity {
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    memory: Option<Memory>,
}

impl Capacity {
    fn observe(previous: Status, result: Result<Memory, Error>) -> Self {
        let memory = match result {
            Ok(memory) if memory.limit_bytes > 0 => memory,
            Err(Error::MemoryLimit) => {
                return Self {
                    status: Status::MemoryLimited,
                    memory: None,
                };
            }
            _ => {
                return Self {
                    status: Status::Unavailable,
                    memory: None,
                };
            }
        };
        let used = u128::from(memory.tracked_bytes.max(memory.resident_bytes));
        let threshold = if matches!(previous, Status::Warning | Status::MemoryLimited) {
            70
        } else {
            80
        };
        let status = if used * 100 >= u128::from(memory.limit_bytes) * threshold {
            Status::Warning
        } else {
            Status::Healthy
        };
        Self {
            status,
            memory: Some(memory),
        }
    }

    fn report(self, previous: Status) {
        match (self.status, self.memory) {
            (Status::Warning, Some(m)) => tracing::warn!(
                event = "lens_storage_memory_pressure",
                limit_bytes = m.limit_bytes,
                tracked_bytes = m.tracked_bytes,
                resident_bytes = m.resident_bytes,
                merge_bytes = m.merge_bytes,
                cgroup_limit_bytes = m.cgroup_limit_bytes,
                host_available_bytes = m.host_available_bytes,
                dynamic_limit_configured = m.dynamic_limit_configured,
                "ClickHouse memory is running low. Check active queries and merges and increase available RAM if pressure persists."
            ),
            (Status::MemoryLimited, _) => tracing::warn!(
                event = "lens_storage_memory_limited",
                "ClickHouse rejected the capacity check at a memory limit"
            ),
            (Status::Unavailable, _) => tracing::warn!(
                event = "lens_storage_capacity_unavailable",
                "Lens cannot read the ClickHouse memory metrics"
            ),
            (Status::Healthy, _) if previous != Status::Starting => tracing::info!(
                event = "lens_storage_capacity_healthy",
                "ClickHouse memory is within budget"
            ),
            _ => {}
        }
    }
}

pub async fn monitor(state: Arc<State>) {
    let mut last_report = tokio::time::Instant::now();
    loop {
        let result = fetch::<Memory>(
            &state.storage.client,
            state.storage.config.storage().writer(),
            &BTreeMap::new(),
        )
        .await
        .and_then(|rows| rows.into_iter().next().ok_or(Error::InvalidResponse));
        let previous = state.capacity.borrow().status;
        let next = Capacity::observe(previous, result);
        state.capacity.send_replace(next);
        if next.status != previous
            || (next.status != Status::Healthy && last_report.elapsed() >= Duration::from_secs(300))
        {
            next.report(previous);
            if matches!(next.status, Status::Warning)
                && let Ok(rows) = fetch::<ActiveQueries>(
                    &state.storage.client,
                    state.storage.config.storage().writer(),
                    &BTreeMap::new(),
                )
                .await
                && let Some(q) = rows.first()
            {
                tracing::warn!(event = "lens_storage_active_queries", visible_query_bytes = q.query_bytes,
                    largest_query_bytes = q.largest_query_bytes, largest_query_hash = %q.largest_query_hash,
                    "ClickHouse active query memory during capacity warning");
            }
            last_report = tokio::time::Instant::now();
        }
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use litellm_storage_clickhouse::Connection;
    use rstest::rstest;
    use testcontainers_modules::{
        clickhouse::ClickHouse,
        testcontainers::{ImageExt, runners::AsyncRunner},
    };

    #[rstest]
    #[case::below_warning(Status::Healthy, 79, 60, 100, Status::Healthy)]
    #[case::tracked_allocation(Status::Healthy, 80, 65, 100, Status::Warning)]
    #[case::resident_pressure(Status::Healthy, 40, 81, 100, Status::Warning)]
    #[case::reduced_budget(Status::Healthy, 40, 40, 50, Status::Warning)]
    #[case::hold_warning(Status::Warning, 70, 40, 100, Status::Warning)]
    #[case::recovered(Status::Warning, 69, 40, 100, Status::Healthy)]
    #[case::unlimited(Status::Healthy, 100, 100, 0, Status::Unavailable)]
    fn reports_headroom_against_the_current_limit(
        #[case] previous: Status,
        #[case] tracked_bytes: u64,
        #[case] resident_bytes: u64,
        #[case] limit_bytes: u64,
        #[case] expected: Status,
    ) {
        let memory = Memory {
            tracked_bytes,
            resident_bytes,
            limit_bytes,
            merge_bytes: 0,
            cgroup_limit_bytes: 0,
            host_available_bytes: 0,
            dynamic_limit_configured: false,
        };
        assert_eq!(Capacity::observe(previous, Ok(memory)).status, expected);
    }

    #[rstest]
    #[case::before_dynamic_limits("25.8.33.6")]
    #[case::qualified(
        "26.9.6.6@sha256:eb4870e7ca7ed70c259eebfcfbee6cf797017f6b5436c2926bbbfe3d4d28486e"
    )]
    #[tokio::test]
    async fn reads_the_effective_limit_from_a_server(#[case] tag: &str) {
        let container = ClickHouse::default()
            .with_tag(tag)
            .with_env_var("CLICKHOUSE_SKIP_USER_SETUP", "1")
            .start()
            .await
            .unwrap();
        let url = format!(
            "http://{}:{}",
            container.get_host().await.unwrap(),
            container.get_host_port_ipv4(8123).await.unwrap()
        );
        let rows = fetch::<Memory>(
            &crate::config::http_client().unwrap(),
            &Connection::writer(&url).unwrap(),
            &BTreeMap::new(),
        )
        .await
        .unwrap();
        let sample = Capacity::observe(Status::Starting, Ok(rows[0]));
        assert_ne!(sample.status, Status::Unavailable, "{rows:?}");
        assert!(rows[0].limit_bytes > 0, "{rows:?}");
    }

    #[rstest]
    #[case::rejection(Error::MemoryLimit, Status::MemoryLimited)]
    #[case::permissions(Error::QueryFailed(403), Status::Unavailable)]
    fn reports_failed_samples(#[case] error: Error, #[case] expected: Status) {
        assert_eq!(
            Capacity::observe(Status::Healthy, Err(error)).status,
            expected
        );
    }
}
