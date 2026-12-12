use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use lens_contract::{
    investigations::Lens,
    worker::{Job, JobStatus, JobTrigger, Progress, Sample},
};
use lens_investigations::{
    LensRepository, WorkerRepository, analysis_checks, can_access, current_job, replace_job,
};

use super::{LocalControl, automatic::is_automatic, rejected, saved};
use crate::{Error, SampleRequest, control::JobBackend, wire};

#[derive(Clone)]
pub(super) struct LocalJob {
    pub control: LocalControl,
    pub lens_id: String,
    pub job_id: String,
    pub attempt: i64,
    pub worker_id: String,
}

impl LocalJob {
    pub(super) fn active<'a>(&self, lens: &'a Lens, now: DateTime<Utc>) -> Result<&'a Job, Error> {
        current_job(lens)
            .filter(|job| {
                job.id == self.job_id
                    && job.worker_id.as_deref() == Some(&self.worker_id)
                    && job.attempts == self.attempt
                    && job.status == JobStatus::Running
                    && job.lease_until.is_some_and(|lease| lease > now)
            })
            .ok_or(Error::JobOwnershipLost)
    }

    pub(super) async fn lens(&self) -> Result<Lens, Error> {
        let worker = self.control.worker().await?;
        if worker.id != self.worker_id {
            return Err(Error::JobOwnershipLost);
        }
        self.control
            .repository
            .get(&self.lens_id)
            .await?
            .filter(|lens| can_access(&worker.scope, &lens.scope))
            .ok_or_else(|| rejected(404, "Lens not found"))
    }

    pub(super) async fn assigned(&self) -> Result<(Lens, Job), Error> {
        let lens = self.lens().await?;
        let job = self.active(&lens, Utc::now())?.clone();
        Ok((lens, job))
    }

    pub(super) async fn release_at(&self, now: DateTime<Utc>) -> Result<(), Error> {
        let assigned = self.clone();
        self.control
            .update(&self.lens_id, move |lens| {
                let active = assigned.active(lens, now)?;
                Ok(replace_job(
                    lens,
                    Job {
                        lease_until: Some(now),
                        ..active.clone()
                    },
                ))
            })
            .await?;
        Ok(())
    }

    async fn read_sample(&self) -> Result<Sample, Error> {
        let (lens, job) = self.assigned().await?;
        if let Some(sample) = job.sample {
            return Ok(sample);
        }
        let selection = (&job.settings).into();
        let sizes = [10_000, 5_000, 2_500, 1_250, 625, 312, 156, 100];
        let mut size = 0;
        let mut cursor = String::new();
        let mut executions = Vec::new();
        let mut totals = None;
        loop {
            let page = self
                .control
                .sources
                .sample(
                    &lens.scope,
                    SampleRequest {
                        selection: &selection,
                        start: job
                            .start
                            .timestamp_millis()
                            .try_into()
                            .map_err(|_| Error::InvalidRequest)?,
                        end: job
                            .end
                            .timestamp_millis()
                            .try_into()
                            .map_err(|_| Error::InvalidRequest)?,
                        offset: 0,
                        page_size: sizes[size],
                        preview: false,
                        exclude_internal: is_automatic(&lens)
                            && job.trigger == JobTrigger::Schedule,
                        cursor: &cursor,
                    },
                )
                .await;
            let page = match page {
                Err(Error::StateStorage(litellm_storage_clickhouse::Error::ResponseTooLarge))
                    if size + 1 < sizes.len() =>
                {
                    size += 1;
                    continue;
                }
                result => result?,
            };
            let (_, selected) = *totals.get_or_insert((page.eligible, page.selected));
            executions.extend(page.executions);
            if page.next_cursor.is_none() || executions.len() as i64 >= selected {
                break;
            }
            let next = page.next_cursor.ok_or(Error::InvalidRequest)?;
            if next == cursor {
                return Err(Error::EvidenceCursorRepeated);
            }
            cursor = next;
        }
        let selected = Sample {
            eligible: totals.map_or(0, |value| value.0),
            selected: executions.len().try_into().map_err(|_| Error::TooLarge)?,
            executions,
            next_cursor: None,
            next_offset: None,
        };
        let assigned = self.clone();
        let updated = self
            .control
            .update(&self.lens_id, move |lens| {
                let active = assigned.active(lens, Utc::now())?;
                if active.sample.is_some() {
                    return Ok(lens.clone());
                }
                Ok(replace_job(
                    lens,
                    Job {
                        sample: Some(selected.clone()),
                        ..active.clone()
                    },
                ))
            })
            .await?;
        self.active(&updated, Utc::now())?
            .sample
            .clone()
            .ok_or_else(|| rejected(409, "Could not freeze the sample"))
    }

    async fn save_progress(&self, body: &Progress) -> Result<(), Error> {
        let (_, job) = self.assigned().await?;
        if let Some(review) = &body.review {
            if job.sample.as_ref().is_none_or(|sample| {
                !sample
                    .executions
                    .iter()
                    .any(|execution| execution.id == review.execution_id)
            }) {
                return Err(rejected(422, "Review references a trace outside this job"));
            }
            let checks = analysis_checks(&job.settings)?;
            if review.extraction.as_ref().is_some_and(|extraction| {
                extraction.observations.iter().any(|observation| {
                    !checks
                        .iter()
                        .any(|check| check.id.as_str() == observation.check_id)
                        || observation
                            .evidence
                            .iter()
                            .any(|quote| quote.execution_id != review.execution_id)
                })
            }) {
                return Err(rejected(
                    422,
                    "Cached review must use enabled checks and only its assigned trace",
                ));
            }
        }
        self.control
            .repository
            .progress(&self.lens_id, &job, body, Utc::now())
            .await
            .map_err(|error| match error {
                lens_investigations::CheckpointError::Ownership => Error::JobOwnershipLost,
                error => error.into(),
            })?
            .ok_or_else(|| rejected(409, "Lens changed concurrently; retry the operation"))?;
        self.control
            .repository
            .heartbeat(&self.worker_id, Utc::now())
            .await?;
        Ok(())
    }
}

impl JobBackend for LocalJob {
    fn checkpoint<'a>(
        &'a self,
        key: &'a str,
    ) -> BoxFuture<'a, Result<Option<lens_investigations::AnalysisCheckpoint>, Error>> {
        response(async move {
            self.assigned().await?;
            Ok(self
                .control
                .repository
                .analysis_checkpoint(&self.lens_id, key)
                .await?)
        })
    }
    fn save_checkpoint<'a>(
        &'a self,
        key: &'a str,
        checkpoint: &'a lens_investigations::AnalysisCheckpoint,
    ) -> BoxFuture<'a, Result<lens_investigations::AnalysisCheckpoint, Error>> {
        response(saved(move || async move {
            let (_, job) = self.assigned().await?;
            Ok(self
                .control
                .repository
                .save_analysis_checkpoint(&self.lens_id, &job, key, checkpoint)
                .await?)
        }))
    }

    fn sample(&self) -> BoxFuture<'_, Result<Sample, Error>> {
        response(saved(|| self.read_sample()))
    }
    fn reviews(&self) -> BoxFuture<'_, Result<Vec<wire::Review>, Error>> {
        response(async move {
            let (_, job) = self.assigned().await?;
            Ok(self.control.repository.reviews(&self.lens_id, &job).await?)
        })
    }
    fn content<'a>(
        &'a self,
        execution_id: &'a str,
        cursor: &'a str,
        offset: usize,
    ) -> BoxFuture<'a, Result<wire::ExecutionContent, Error>> {
        response(async move {
            let (lens, job) = self.assigned().await?;
            let execution = job
                .sample
                .as_ref()
                .and_then(|sample| {
                    sample
                        .executions
                        .iter()
                        .find(|execution| execution.id == execution_id)
                })
                .ok_or_else(|| rejected(404, "Execution is outside this job's sample"))?;
            self.control
                .sources
                .content(
                    &lens.scope,
                    execution,
                    cursor,
                    Some(offset.try_into().map_err(|_| Error::InvalidRequest)?),
                )
                .await
        })
    }
    fn model<'a>(
        &'a self,
        body: &'a wire::ModelRequest,
        schema: Option<lens_analysis::ResponseSchema<'a>>,
    ) -> BoxFuture<'a, Result<wire::ModelResult, Error>> {
        response(self.analyze(body, schema))
    }
    fn progress<'a>(&'a self, body: &'a Progress) -> BoxFuture<'a, Result<(), Error>> {
        response(saved(|| self.save_progress(body)))
    }
    fn heartbeat(&self) -> BoxFuture<'_, Result<(), Error>> {
        Box::pin(async move {
            self.save_progress(&Progress::default())
                .await
                .map_err(super::heartbeat_error)
        })
    }
    fn finish<'a>(&'a self, result: &'a wire::Result) -> BoxFuture<'a, Result<(), Error>> {
        response(saved(|| self.save_result(result)))
    }
}

fn response<'a, T: Send + 'a>(
    future: impl std::future::Future<Output = Result<T, Error>> + Send + 'a,
) -> BoxFuture<'a, Result<T, Error>> {
    Box::pin(async move { future.await.map_err(super::backend_error) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        control::JobClient,
        local::fixtures::{FailedSave, StoredJob, stored_job},
        worker::Execution,
    };
    use lens_investigations::{AnalysisCheckpoint, TerminalStatus, end_job};
    use rstest::{fixture, rstest};
    use serde_json::json;
    use std::{
        sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        },
        time::Duration,
    };
    use tokio::{sync::Notify, time::Instant};

    const CHECKPOINT: &str = "candidate";

    fn decode<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> T {
        serde_json::from_value(value).unwrap()
    }

    #[fixture]
    async fn sampled_job(#[future(awt)] stored_job: StoredJob) -> StoredJob {
        let state = &stored_job.job.control.sources.0;
        let storage = &state.storage;
        storage.ensure_schema().await.unwrap();
        state.schema_ready.store(true, Ordering::Release);
        litellm_traces_clickhouse::insert_rows(
            &storage.client,
            storage.config.storage().writer(),
            storage.config.storage().database(),
            litellm_traces_clickhouse::InsertTable::OtelTraces,
            vec![decode(json!({
                "Timestamp": Utc::now().timestamp_nanos_opt().unwrap(), "TraceId": "trace-test",
                "SpanId": "span-test", "TeamId": "team-test", "Output": "Refund failed"
            }))],
        )
        .await
        .unwrap();
        change_job(&stored_job.job, |job| Job {
            sample: Some(
                serde_json::from_str(include_str!("../../tests/fixtures/sample.json")).unwrap(),
            ),
            ..job.clone()
        })
        .await;
        stored_job
    }

    async fn change_job(job: &LocalJob, change: fn(&Job) -> Job) -> Lens {
        job.control
            .update(&job.lens_id, move |lens| {
                Ok(replace_job(lens, change(current_job(lens).unwrap())))
            })
            .await
            .unwrap()
    }

    #[derive(Clone, Copy, Debug)]
    enum Save {
        Progress,
        Checkpoint,
        Result,
    }

    async fn save(job: &LocalJob, kind: Save) -> Result<(), Error> {
        match kind {
            Save::Progress => {
                let progress = Progress {
                    stage: Some("Reading executions".into()),
                    review: Some(decode(json!({
                        "execution_id": "run-test", "trace_id": "trace-test",
                        "agent": "Refund agent", "name": "Refund review",
                        "model": "test-analysis", "duration_ms": 1, "at": "2026-01-01T01:00:00Z",
                        "content_version": "current-content", "extraction": {}
                    }))),
                    ..Progress::default()
                };
                JobBackend::progress(job, &progress).await
            }
            Save::Checkpoint => {
                JobBackend::save_checkpoint(job, CHECKPOINT, &checkpoint()).await?;
                Ok(())
            }
            Save::Result => {
                let result = decode(json!({
                    "coverage": {"eligible": 1, "selected": 1, "screened": 1},
                    "findings": [{
                        "title": "Refund outcome", "description": "The refund did not complete",
                        "check_id": "correct", "kind": "issue",
                        "evidence": [{"execution_id": "run-test", "span_id": "span-test", "quote": "Refund failed"}]
                    }],
                    "assessments": [], "review_versions": [], "error": ""
                }));
                JobBackend::finish(job, &result).await
            }
        }
    }

    fn checkpoint() -> AnalysisCheckpoint {
        decode(json!({"stage": "checking", "result": {"findings": []}}))
    }

    async fn assert_saved_once(job: &LocalJob, kind: Save) {
        let lens = job.lens().await.unwrap();
        let saved = &lens.jobs[0];
        match kind {
            Save::Progress => {
                assert_eq!((saved.reviewed, saved.reviews.len()), (1, 1));
                assert_eq!(saved.steps.len(), 1);
            }
            Save::Checkpoint => {
                let stored = job
                    .control
                    .repository
                    .analysis_checkpoint(&job.lens_id, CHECKPOINT)
                    .await
                    .unwrap();
                assert_eq!(json!(stored), json!(checkpoint()));
            }
            Save::Result => {
                assert_eq!(saved.status, JobStatus::Completed);
                assert_eq!(lens.findings.len(), 1);
            }
        }
    }

    #[rstest]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_failed_save_is_repeated_and_takes_effect_once(
        #[future(awt)] sampled_job: StoredJob,
        #[values(Save::Progress, Save::Checkpoint, Save::Result)] kind: Save,
        #[values(false, true)] written: bool,
    ) {
        let saves = Arc::new(AtomicUsize::new(0));
        let counted = saves.clone();
        let (_server, job) = sampled_job
            .with_failing_saves(move || {
                (counted.fetch_add(1, Ordering::SeqCst) == 0).then_some(FailedSave {
                    written,
                    answered_after: Duration::ZERO,
                })
            })
            .await;
        save(&job, kind).await.unwrap();
        assert!(saves.load(Ordering::SeqCst) >= 1);
        assert_saved_once(&sampled_job.job, kind).await;
    }

    #[rstest]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_sample_is_frozen_after_a_failed_save(
        #[future(awt)] sampled_job: StoredJob,
        #[values(false, true)] written: bool,
    ) {
        change_job(&sampled_job.job, |job| Job {
            sample: None,
            ..job.clone()
        })
        .await;
        let saves = Arc::new(AtomicUsize::new(0));
        let (_server, job) = sampled_job
            .with_failing_saves(move || {
                (saves.fetch_add(1, Ordering::SeqCst) == 0).then_some(FailedSave {
                    written,
                    answered_after: Duration::ZERO,
                })
            })
            .await;
        let sample = JobBackend::sample(&job).await.unwrap();
        let lens = sampled_job.job.lens().await.unwrap();
        assert_eq!(json!(lens.jobs[0].sample), json!(sample));
    }

    #[rstest]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_failed_policy_read_does_not_drop_the_result(#[future(awt)] sampled_job: StoredJob) {
        let (_server, job) = sampled_job.with_one_failed_policy_read().await;
        save(&job, Save::Result).await.unwrap();
        assert_saved_once(&sampled_job.job, Save::Result).await;
    }

    #[rstest]
    #[case::never_written(false)]
    #[case::written_without_an_answer(true)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_save_outlasts_a_stall_longer_than_its_write_window(
        #[future(awt)] sampled_job: StoredJob,
        #[case] written: bool,
    ) {
        let recovers = Instant::now() + Duration::from_secs(35);
        let (_server, job) = sampled_job
            .with_failing_saves(move || {
                (Instant::now() < recovers).then_some(FailedSave {
                    written,
                    answered_after: Duration::from_secs(60),
                })
            })
            .await;
        save(&job, Save::Progress).await.unwrap();
        assert!(Instant::now() >= recovers);
        assert_saved_once(&sampled_job.job, Save::Progress).await;
    }

    #[rstest]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn repeating_a_save_never_takes_back_a_job_the_worker_lost(
        #[future(awt)] sampled_job: StoredJob,
        #[values(Save::Progress, Save::Checkpoint, Save::Result)] kind: Save,
        #[values(
            |job: &Job| Job { worker_id: Some("other-worker".into()), attempts: job.attempts + 1, ..job.clone() },
            |job: &Job| Job { lease_until: Some(Utc::now()), ..job.clone() },
            |job: &Job| end_job(job, TerminalStatus::Cancelled, Utc::now())
        )]
        lose: fn(&Job) -> Job,
    ) {
        let lost = Arc::new(AtomicBool::new(false));
        let failed = Arc::new(Notify::new());
        let (recovered, first) = (lost.clone(), failed.clone());
        let (_server, job) = sampled_job
            .with_failing_saves(move || {
                first.notify_one();
                (!recovered.load(Ordering::SeqCst)).then_some(FailedSave {
                    written: false,
                    answered_after: Duration::ZERO,
                })
            })
            .await;
        let losing = async {
            failed.notified().await;
            let lens =
                tokio::time::timeout(Duration::from_secs(10), change_job(&sampled_job.job, lose))
                    .await
                    .expect("the repeated save blocked another write");
            lost.store(true, Ordering::SeqCst);
            lens
        };
        let (result, lens) = tokio::join!(save(&job, kind), losing);
        assert!(matches!(result, Err(Error::JobOwnershipLost)), "{result:?}");
        assert_eq!(json!(sampled_job.job.lens().await.unwrap()), json!(lens));
    }

    #[rstest]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn stopping_the_worker_does_not_wait_for_a_repeated_save(
        #[future(awt)] sampled_job: StoredJob,
    ) {
        let failures = Arc::new(AtomicUsize::new(0));
        let third = Arc::new(Notify::new());
        let (counted, reached) = (failures.clone(), third.clone());
        let (_server, job) = sampled_job
            .with_failing_saves(move || {
                if counted.fetch_add(1, Ordering::SeqCst) == 2 {
                    reached.notify_one();
                }
                Some(FailedSave {
                    written: false,
                    answered_after: Duration::ZERO,
                })
            })
            .await;
        let (_, assigned) = sampled_job.job.assigned().await.unwrap();
        let claim = wire::Claim {
            lens_id: job.lens_id.clone(),
            job: assigned,
            findings: vec![],
            reviews: None,
        };
        let slots = Arc::new(tokio::sync::Semaphore::new(1));
        let client = JobClient::local(Arc::new(job), 1, slots);
        let outcome = tokio::time::timeout(
            Duration::from_secs(20),
            crate::worker::execute_until(claim, client, third.notified()),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(outcome, Execution::Interrupted);
        assert_eq!(failures.load(Ordering::SeqCst), 3);
    }
}
