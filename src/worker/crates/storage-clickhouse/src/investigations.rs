mod checkpoints;
mod history;
mod pending;
mod reviews;
mod scheduling;
mod schema;
mod trace_findings;
mod workers;
mod writes;

use chrono::{DateTime, Utc};
use lens_contract::{
    investigations::{FindingFrequency, Lens, Scope, public},
    worker::Job,
};
use lens_investigations::{
    LensRepository, RepositoryError, TerminalStatus, can_access, current_job, due_at, end_job,
    replace_job,
};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{
    Error,
    state::{Change, ClickHouseState, Snapshot},
};
pub(crate) use pending::Pending;

const KEY_ENCODING: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

#[derive(Clone)]
pub struct Investigations(pub ClickHouseState);

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredLens {
    lens: Lens,
    #[serde(deserialize_with = "Option::deserialize")]
    due_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    deleted: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ArchivedJob {
    lens_id: String,
    parent_key: String,
    archived_version: i64,
    #[serde(serialize_with = "public::serialize")]
    job: Job,
}

fn failure(error: Error) -> RepositoryError {
    match error {
        Error::StateConflict | Error::StateExists => RepositoryError::Conflict,
        error => RepositoryError::Unavailable(Box::new(error)),
    }
}

fn key(namespace: &str, identity: impl Serialize) -> Result<String, RepositoryError> {
    let identity = serde_json::to_string(&identity)
        .map_err(|error| RepositoryError::Unavailable(Box::new(error)))?;
    Ok(format!(
        "{namespace}/{}",
        utf8_percent_encode(&identity, KEY_ENCODING)
    ))
}

fn document(value: impl Serialize) -> Result<Value, RepositoryError> {
    serde_json::to_value(value).map_err(|error| RepositoryError::Unavailable(Box::new(error)))
}

fn decode<T: DeserializeOwned>(value: Value) -> Result<T, RepositoryError> {
    if value.is_array() {
        return Err(failure(Error::InvalidState));
    }
    serde_json::from_value(value).map_err(|error| RepositoryError::Unavailable(Box::new(error)))
}

fn stored(lens: &Lens, deleted: bool) -> Result<Value, RepositoryError> {
    document(StoredLens {
        lens: lens.clone(),
        due_at: if deleted { None } else { due_at(lens) },
        deleted,
    })
}

impl Investigations {
    async fn snapshot(&self, id: &str) -> Result<Snapshot, RepositoryError> {
        self.0.read(&key("lens", (id,))?).await.map_err(failure)
    }

    pub async fn id_reserved(&self, id: &str) -> Result<bool, RepositoryError> {
        Ok(!self.snapshot(id).await?.value.is_null())
    }

    async fn archive_changes(
        &self,
        parent: &Snapshot,
        previous: &Lens,
        updated: &Lens,
    ) -> Result<Vec<Change>, RepositoryError> {
        let removed: Vec<_> = previous
            .jobs
            .iter()
            .filter(|job| !updated.jobs.iter().any(|retained| retained.id == job.id))
            .collect();
        let keys: Vec<_> = removed
            .iter()
            .map(|job| key("run", (&previous.id, &job.id)))
            .collect::<Result<_, _>>()?;
        let references: Vec<_> = keys.iter().map(String::as_str).collect();
        let snapshots = self.0.read_many(&references).await.map_err(failure)?;
        removed
            .into_iter()
            .zip(snapshots)
            .filter(|(_, snapshot)| snapshot.value.is_null())
            .map(|(job, snapshot)| {
                Ok(Change {
                    previous: snapshot,
                    value: document(ArchivedJob {
                        lens_id: previous.id.clone(),
                        parent_key: parent.head.key.clone(),
                        archived_version: updated.version,
                        job: job.clone(),
                    })?,
                })
            })
            .collect()
    }

    async fn publish_lens(
        &self,
        writer: writes::Writer,
        previous: Snapshot,
        current: &StoredLens,
        candidate: &Lens,
        deleted: bool,
        records: Vec<Change>,
    ) -> Result<Lens, RepositoryError> {
        if current.lens.id != candidate.id {
            return Err(failure(Error::InvalidState));
        }
        if current.deleted == deleted && document(candidate)? == document(&current.lens)? {
            writer.commit(records).await?;
            return Ok(current.lens.clone());
        }
        let updated = Lens {
            version: current
                .lens
                .version
                .checked_add(1)
                .ok_or_else(|| failure(Error::InvalidState))?,
            ..candidate.clone()
        };
        let archives = self
            .archive_changes(&previous, &current.lens, &updated)
            .await?;
        let changes = std::iter::once(Change {
            previous,
            value: stored(&updated, deleted)?,
        })
        .chain(archives)
        .chain(records)
        .collect();
        writer.commit(changes).await?;
        Ok(updated)
    }
}

impl LensRepository for Investigations {
    async fn lenses(&self, scope: &Scope) -> Result<Vec<Lens>, RepositoryError> {
        let mut cursor = String::new();
        let mut lenses = Vec::new();
        loop {
            let keys = self.0.keys("lens/", &cursor, 128).await.map_err(failure)?;
            let Some(last) = keys.last() else {
                break;
            };
            let references: Vec<_> = keys.iter().map(String::as_str).collect();
            let records = self.0.read_many(&references).await.map_err(failure)?;
            for record in records {
                if record.value.is_null() {
                    continue;
                }
                let stored: StoredLens = decode(record.value)?;
                if !stored.deleted && can_access(scope, &stored.lens.scope) {
                    lenses.push(stored.lens);
                }
            }
            cursor = last.clone();
        }
        lenses.sort_by(|left, right| left.id.cmp(&right.id));
        Ok(lenses)
    }

    async fn get(&self, lens_id: &str) -> Result<Option<Lens>, RepositoryError> {
        let snapshot = self.snapshot(lens_id).await?;
        if snapshot.value.is_null() {
            return Ok(None);
        }
        let stored: StoredLens = decode(snapshot.value)?;
        Ok((!stored.deleted).then_some(stored.lens))
    }

    async fn create(&self, lens: &Lens) -> Result<Lens, RepositoryError> {
        let writer = self.writer(&lens.id).await?;
        let previous = self.snapshot(&lens.id).await?;
        if !previous.value.is_null() {
            return Err(RepositoryError::Conflict);
        }
        writer
            .commit(vec![Change {
                previous,
                value: stored(lens, false)?,
            }])
            .await?;
        Ok(lens.clone())
    }

    async fn delete(&self, lens_id: &str, scope: &Scope) -> Result<bool, RepositoryError> {
        let writer = self.writer(lens_id).await?;
        let previous = self.snapshot(lens_id).await?;
        if previous.value.is_null() {
            return Ok(false);
        }
        let current: StoredLens = decode(previous.value.clone())?;
        if current.deleted || !can_access(scope, &current.lens.scope) {
            return Ok(false);
        }
        let candidate = current_job(&current.lens).map_or_else(
            || current.lens.clone(),
            |job| {
                replace_job(
                    &current.lens,
                    end_job(job, TerminalStatus::Cancelled, Utc::now()),
                )
            },
        );
        self.publish_lens(writer, previous, &current, &candidate, true, Vec::new())
            .await?;
        Ok(true)
    }

    async fn replace(&self, expected: &Lens, candidate: &Lens) -> Result<Lens, RepositoryError> {
        if expected.id != candidate.id {
            return Err(failure(Error::InvalidState));
        }
        let writer = self.writer(&expected.id).await?;
        let previous = self.snapshot(&expected.id).await?;
        if previous.value.is_null() {
            return Err(RepositoryError::Conflict);
        }
        let current: StoredLens = decode(previous.value.clone())?;
        if current.deleted || current.lens.version != expected.version {
            return Err(RepositoryError::Conflict);
        }
        self.publish_lens(writer, previous, &current, candidate, false, Vec::new())
            .await
    }

    async fn jobs(&self, lens_id: &str, offset: u64) -> Result<Vec<Job>, RepositoryError> {
        self.history(lens_id, offset, None).await
    }

    async fn frequency(&self, lens_id: &str) -> Result<FindingFrequency, RepositoryError> {
        self.finding_frequency(lens_id).await
    }

    async fn job(&self, lens_id: &str, job_id: &str) -> Result<Option<Job>, RepositoryError> {
        Ok(self
            .history(lens_id, 0, Some(job_id))
            .await?
            .into_iter()
            .next())
    }
}
