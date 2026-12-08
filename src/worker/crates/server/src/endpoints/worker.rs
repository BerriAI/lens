use std::{
    future::Future,
    time::{Duration, Instant},
};

use super::{Endpoints, connection::endpoint_url, digest};
use crate::{ApiError, EvalApiError};
use chrono::{DateTime, Utc};
use futures_util::{StreamExt, stream};
use lens_contract::eval::{CaseError, CaseResult, RunStatus};
use lens_evals_sdk::model::Case;
use litellm_storage_clickhouse::{
    Error as StorageError, EvalError,
    evals::StoredRun,
    state::{Change, Snapshot},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize)]
struct Job {
    team: String,
    run: String,
    #[serde(default)]
    lease_until: Option<DateTime<Utc>>,
}

enum Disposition {
    Requeue,
    Retire,
}

impl Endpoints {
    pub async fn serve(&self) {
        let mut interval = tokio::time::interval(Duration::from_secs(1));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            if self.dispatch_pending().await.is_err() {
                tracing::warn!("Could not dispatch pending endpoint evals");
            }
        }
    }

    pub async fn dispatch_pending(&self) -> Result<(), EvalApiError> {
        let state = self.store.state();
        if !litellm_storage_clickhouse::workspace::developer(state).await {
            return Ok(());
        }
        let mut after = String::new();
        loop {
            let keys = state.keys("eval-endpoint-job/", &after, 100).await?;
            let Some(last) = keys.last() else {
                return Ok(());
            };
            let rows = state
                .read_many(&keys.iter().map(String::as_str).collect::<Vec<_>>())
                .await?;
            let mut work = stream::iter(rows.into_iter().filter(|row| !row.value.is_null()))
                .map(|row| self.dispatch(row))
                .buffer_unordered(4);
            while let Some(result) = work.next().await {
                if let Err(error) = result
                    && !matches!(error, EvalApiError::EvalStore(EvalError::RunCancelled))
                {
                    tracing::warn!(%error, "Endpoint dispatch will retry");
                }
            }
            if keys.len() < 100 {
                return Ok(());
            }
            after = last.clone();
        }
    }

    async fn dispatch(&self, snapshot: Snapshot) -> Result<(), EvalApiError> {
        let state = self.store.state();
        let key = snapshot.head.key.clone();
        let mut job: Job = serde_json::from_value(snapshot.value.clone())?;
        let now = Utc::now();
        if job.lease_until.is_some_and(|until| until > now) {
            return Ok(());
        }
        let run = self.store.get(&job.team, &job.run).await?;
        job.lease_until = None;
        let pending = serde_json::to_value(&job)?;
        job.lease_until = Some(
            now + chrono::Duration::milliseconds(
                i64::try_from(run.request.timeout_per_trial_ms).unwrap_or(120_000),
            ) + chrono::Duration::seconds(60),
        );
        let claim = serde_json::to_value(&job)?;
        match state
            .commit(vec![Change {
                previous: snapshot,
                value: claim.clone(),
            }])
            .await
        {
            Ok(()) => (),
            Err(StorageError::StateConflict) => return Ok(()),
            Err(error) => return Err(error.into()),
        }
        let work = self.dispatch_claimed(&key, &claim, &job, &run).await;
        let next = if matches!(work, Ok(Disposition::Retire)) {
            Value::Null
        } else {
            pending
        };
        state
            .update(
                &key,
                |value| {
                    if *value == claim {
                        next.clone()
                    } else {
                        value.clone()
                    }
                },
                3,
            )
            .await?;
        work.map(|_| ())
    }

    async fn dispatch_claimed(
        &self,
        key: &str,
        claim: &Value,
        job: &Job,
        run: &StoredRun,
    ) -> Result<Disposition, EvalApiError> {
        let state = self.store.state();
        if state.read(key).await?.value != *claim {
            return Ok(Disposition::Requeue);
        }
        let missing = run.cases.iter().find_map(|case| {
            (0..run.request.trials)
                .find(|trial| {
                    !run.trials
                        .iter()
                        .any(|t| t.case_id == case.id && t.trial == *trial)
                })
                .map(|trial| (case, trial))
        });
        if run.run.status == RunStatus::Running {
            if let Some((case, trial)) = missing {
                let url = run
                    .endpoint
                    .as_deref()
                    .ok_or(ApiError::InvalidRequest("Missing registered endpoint"))?;
                let io = run
                    .request
                    .agent_io
                    .clone()
                    .ok_or(ApiError::InvalidRequest("Missing endpoint mapping"))?;
                let request_id = format!(
                    "lens-{}",
                    digest(serde_json::to_vec(&(&job.run, &case.id, trial))?)
                );
                let started = Instant::now();
                let execute = async {
                    let result = match self.policy.executor(&endpoint_url(url)?, io).await {
                        Ok(executor) => {
                            let input = Case {
                                id: case.id.clone(),
                                input: case.input.clone(),
                                expected: case.expected.clone(),
                                followups: case.followups.clone(),
                                meta: Default::default(),
                            };
                            if !litellm_storage_clickhouse::workspace::developer(state).await {
                                return Ok::<_, EvalApiError>(None);
                            }
                            let result = executor
                                .run(
                                    input,
                                    request_id,
                                    Duration::from_millis(run.request.timeout_per_trial_ms),
                                )
                                .await;
                            serde_json::from_value(serde_json::to_value(result)?)?
                        }
                        Err(error) => CaseResult {
                            trace: None,
                            output: None,
                            error: Some(CaseError {
                                r#type: "AgentError".into(),
                                message: error.to_string(),
                            }),
                            cost_usd: None,
                            duration_ms: None,
                        },
                    };
                    Ok(Some(result))
                };
                let Some(Some(result)) = run_while_claimed(execute, || async {
                    Ok(state.read(key).await?.value != *claim)
                })
                .await
                .transpose()?
                else {
                    return Ok(Disposition::Requeue);
                };
                self.store
                    .put_result(
                        &job.team,
                        &job.run,
                        &case.id,
                        trial,
                        CaseResult {
                            duration_ms: Some(started.elapsed().as_millis() as u64),
                            ..result
                        },
                        Utc::now(),
                    )
                    .await?;
            }
            if missing.is_none() || run.trials.len() as u64 + 1 >= run.run.expected_trials {
                self.store.finish(&job.team, &job.run, Utc::now()).await?;
            } else {
                return Ok(Disposition::Requeue);
            }
        }
        Ok(Disposition::Retire)
    }
}

async fn run_while_claimed<T, F: Future<Output = Result<bool, StorageError>>>(
    execute: impl Future<Output = T>,
    mut claim_lost: impl FnMut() -> F,
) -> Option<T> {
    let watch = async {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            match claim_lost().await {
                Ok(true) => return,
                Ok(false) => (),
                Err(error) => tracing::debug!(%error, "Could not check endpoint job claim"),
            }
        }
    };
    tokio::select! {
        result = execute => Some(result),
        () = watch => None,
    }
}

#[cfg(test)]
mod tests {
    use rstest::rstest;
    use tokio::sync::Notify;

    use super::*;

    #[rstest]
    #[tokio::test]
    async fn read_failure_does_not_interrupt_agent_call() {
        let read_attempted = Notify::new();
        let execute = async {
            read_attempted.notified().await;
            "trial result"
        };
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            run_while_claimed(execute, || async {
                read_attempted.notify_one();
                Err(StorageError::StateUnavailable)
            }),
        )
        .await
        .unwrap();
        assert_eq!(result, Some("trial result"));
    }
}
