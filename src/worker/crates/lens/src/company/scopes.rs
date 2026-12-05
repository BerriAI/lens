use super::analysis::rows;
use crate::{Error, State};
use chrono::{Days, NaiveDate, Utc};
use litellm_storage_clickhouse::{Parameter, execute_parameterized_statement};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{Arc, atomic::Ordering},
    time::Duration,
};

const DAY_TIMEOUT: Duration = Duration::from_secs(120);
const REST: Duration = Duration::from_millis(100);
const RECHECK: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
struct Filled {
    day: NaiveDate,
}

async fn pending(state: &State) -> Result<Vec<NaiveDate>, Error> {
    let today = Utc::now().date_naive();
    let oldest = today - Days::new(u64::from(state.storage.config.retention_days()));
    let filled: BTreeSet<NaiveDate> = rows::<Filled>(
        state,
        "SELECT DISTINCT Day AS day FROM lens_scope_days WHERE Filled",
        &BTreeMap::new(),
    )
    .await?
    .into_iter()
    .map(|row| row.day)
    .collect();
    Ok(today
        .iter_days()
        .rev()
        .take_while(|day| *day >= oldest)
        .filter(|day| !filled.contains(day))
        .collect())
}

async fn fill_day(state: &State, day: NaiveDate) -> Result<(), Error> {
    let storage = state.storage.config.storage();
    let sql = include_str!("scopes.sql").replace("{db}", &format!("`{}`", storage.database()));
    Ok(execute_parameterized_statement(
        &state.storage.client,
        &storage.writer().for_backfill(),
        &sql,
        &[("day", Parameter::Text(day.to_string()))],
        DAY_TIMEOUT,
    )
    .await?)
}

pub async fn fill_scopes(state: &State) -> Result<(), Error> {
    for day in pending(state).await? {
        fill_day(state, day).await?;
        tokio::time::sleep(REST).await;
    }
    Ok(())
}

pub async fn serve_scope_fill(state: Arc<State>) {
    loop {
        if state.schema_ready.load(Ordering::Acquire) && fill_scopes(&state).await.is_err() {
            tracing::warn!("Gateway scope fill will retry");
        }
        tokio::time::sleep(RECHECK).await;
    }
}
