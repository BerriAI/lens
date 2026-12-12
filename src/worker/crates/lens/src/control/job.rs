use crate::{Error, wire};
use futures_util::future::BoxFuture;
use lens_analysis::ResponseSchema;
use lens_investigations::AnalysisCheckpoint;
use std::{future::Future, sync::Arc, time::Duration};
use tokio::sync::Semaphore;

pub trait JobBackend: Send + Sync {
    fn query<'a>(
        &'a self,
        _execution_ids: &'a [String],
        _sql: &'a str,
    ) -> BoxFuture<'a, Result<serde_json::Value, Error>> {
        Box::pin(async { Err(Error::InvalidRequest) })
    }
    fn checkpoint<'a>(
        &'a self,
        _key: &'a str,
    ) -> BoxFuture<'a, Result<Option<AnalysisCheckpoint>, Error>> {
        Box::pin(async { Ok(None) })
    }
    fn save_checkpoint<'a>(
        &'a self,
        _key: &'a str,
        checkpoint: &'a AnalysisCheckpoint,
    ) -> BoxFuture<'a, Result<AnalysisCheckpoint, Error>> {
        Box::pin(async move { Ok(checkpoint.clone()) })
    }
    fn sample(&self) -> BoxFuture<'_, Result<wire::Sample, Error>>;
    fn reviews(&self) -> BoxFuture<'_, Result<Vec<wire::Review>, Error>>;
    fn content<'a>(
        &'a self,
        execution_id: &'a str,
        cursor: &'a str,
        offset: usize,
    ) -> BoxFuture<'a, Result<wire::ExecutionContent, Error>>;
    fn model<'a>(
        &'a self,
        request: &'a wire::ModelRequest,
        schema: Option<ResponseSchema<'a>>,
    ) -> BoxFuture<'a, Result<wire::ModelResult, Error>>;
    fn progress<'a>(&'a self, progress: &'a wire::Progress) -> BoxFuture<'a, Result<(), Error>>;
    fn activity_outcome<'a>(
        &'a self,
        _id: &'a str,
        _completed: bool,
    ) -> BoxFuture<'a, Result<(), Error>> {
        Box::pin(async { Ok(()) })
    }
    fn heartbeat(&self) -> BoxFuture<'_, Result<(), Error>> {
        Box::pin(async move { self.progress(&wire::Progress::default()).await })
    }
    fn finish<'a>(&'a self, result: &'a wire::Result) -> BoxFuture<'a, Result<(), Error>>;
}

pub(crate) async fn retrying<T, F: Future<Output = Result<T, Error>>>(
    attempts: u32,
    retryable: impl Fn(&Error) -> bool,
    mut call: impl FnMut() -> F,
) -> Result<T, Error> {
    for attempt in 1..attempts {
        match call().await {
            Err(ref error) if retryable(error) => {
                let requested = match error {
                    Error::Control { retry_after, .. } => retry_after.unwrap_or_default(),
                    _ => 0,
                };
                tokio::time::sleep(Duration::from_secs(
                    requested.max(1 << (attempt - 1)).min(60),
                ))
                .await;
            }
            result => return result,
        }
    }
    call().await
}

#[derive(Clone)]
pub struct JobClient {
    backend: Arc<dyn JobBackend>,
    model_slots: Arc<Semaphore>,
    global_slots: Arc<Semaphore>,
}

impl JobClient {
    pub async fn query(
        &self,
        execution_ids: &[String],
        sql: &str,
    ) -> Result<serde_json::Value, Error> {
        self.backend.query(execution_ids, sql).await
    }
    pub fn local(
        backend: Arc<dyn JobBackend>,
        concurrency: usize,
        global_slots: Arc<Semaphore>,
    ) -> Self {
        Self {
            backend,
            model_slots: Arc::new(Semaphore::new(concurrency.clamp(1, 16))),
            global_slots,
        }
    }

    pub async fn checkpoint(&self, key: &str) -> Result<Option<AnalysisCheckpoint>, Error> {
        self.backend.checkpoint(key).await
    }
    pub async fn save_checkpoint(
        &self,
        key: &str,
        checkpoint: &AnalysisCheckpoint,
    ) -> Result<AnalysisCheckpoint, Error> {
        self.backend.save_checkpoint(key, checkpoint).await
    }
    pub async fn sample(&self) -> Result<wire::Sample, Error> {
        self.backend.sample().await
    }

    pub async fn reviews(&self) -> Result<Vec<wire::Review>, Error> {
        self.backend.reviews().await
    }

    pub async fn finish(&self, result: &wire::Result) -> Result<(), Error> {
        self.backend.finish(result).await
    }

    pub async fn heartbeat(&self) -> Result<(), Error> {
        self.backend.heartbeat().await
    }

    pub async fn progress(&self, progress: &wire::Progress) -> Result<(), Error> {
        self.backend.progress(progress).await
    }

    pub async fn activity_outcome(&self, id: &str, completed: bool) -> Result<(), Error> {
        self.backend.activity_outcome(id, completed).await
    }

    pub async fn content(
        &self,
        execution_id: &str,
        cursor: &str,
        offset: usize,
    ) -> Result<wire::ExecutionContent, Error> {
        self.backend.content(execution_id, cursor, offset).await
    }

    pub async fn model(&self, body: &wire::ModelRequest) -> Result<wire::ModelResult, Error> {
        self.structured_model(body, None).await
    }

    pub async fn structured_model(
        &self,
        body: &wire::ModelRequest,
        schema: Option<ResponseSchema<'_>>,
    ) -> Result<wire::ModelResult, Error> {
        let _permit = self
            .model_slots
            .acquire()
            .await
            .map_err(|_| Error::Unavailable)?;
        let _global_permit = self
            .global_slots
            .acquire()
            .await
            .map_err(|_| Error::Unavailable)?;
        retrying(5, Error::retryable, || self.backend.model(body, schema)).await
    }
}
