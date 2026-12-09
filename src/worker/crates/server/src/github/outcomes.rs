use std::{
    collections::BTreeMap,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Json,
    extract::{Path, State},
    http::HeaderMap,
};
use chrono::{DateTime, Utc};
use lens_auth::SessionRepository;
use lens_contract::{auth::Identity, github::Connection};
use litellm_storage_clickhouse::state::Change;
use litellm_traces::{PullRequestState, TraceOutcome, TraceSummary};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{App, GitHubApp, GitHubError, owner, remote, service};

const CACHE_SECONDS: i64 = 300;
const FAILURE_SECONDS: i64 = 60;
const CONNECTIONS_PER_READ: usize = 8;
const MAX_CACHE_ENTRIES: usize = 128;

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Pull {
    state: PullRequestState,
    merged_at: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
struct GitHubPull {
    state: String,
    draft: bool,
    merged_at: Option<DateTime<Utc>>,
}

impl From<GitHubPull> for Pull {
    fn from(pull: GitHubPull) -> Self {
        let state = match (pull.merged_at.is_some(), pull.state.as_str(), pull.draft) {
            (true, _, _) => PullRequestState::Merged,
            (_, "closed", _) => PullRequestState::Closed,
            (_, _, true) => PullRequestState::Draft,
            _ => PullRequestState::Open,
        };
        Self {
            state,
            merged_at: pull.merged_at,
        }
    }
}

async fn fetch(
    github: &GitHubApp,
    connection: &Connection,
    number: u32,
) -> Result<Pull, GitHubError> {
    let token = github.installation_token(connection).await?;
    let repository = github.repository(connection, &token).await?;
    github
        .request::<GitHubPull>(
            reqwest::Method::GET,
            &format!("/repos/{}/pulls/{number}", repository.full_name),
            &token,
            None,
        )
        .await
        .map(Into::into)
}

pub(super) async fn service_pull<R: SessionRepository>(
    State(app): State<Arc<App<R>>>,
    headers: HeaderMap,
    Path((id, number)): Path<(String, u32)>,
) -> Result<Json<Pull>, GitHubError> {
    let stored = service::authenticated(&app, &headers, &id, false).await?;
    let github = service::enabled(&app)?;
    if number == 0 {
        return Err(GitHubError::Invalid("Invalid pull request number"));
    }
    app.admission.admit(Instant::now())?;
    Ok(Json(
        fetch(github, &stored.connection.connection, number).await?,
    ))
}

#[derive(Deserialize, Serialize)]
struct Cached {
    expires: i64,
    pull: Option<Pull>,
}

pub struct OutcomeSync<R> {
    app: Arc<App<R>>,
    admission: Arc<service::Admission>,
}

impl<R> Clone for OutcomeSync<R> {
    fn clone(&self) -> Self {
        Self {
            app: self.app.clone(),
            admission: self.admission.clone(),
        }
    }
}

impl<R> OutcomeSync<R> {
    pub(super) fn new(app: Arc<App<R>>) -> Self {
        Self {
            app,
            admission: Arc::new(service::Admission::default()),
        }
    }

    pub(crate) async fn enrich(&self, identity: &Identity, summaries: &mut [TraceSummary]) {
        if self.app.settings.github.is_none() && self.app.settings.remote.is_none() {
            return;
        }
        let Ok(owner) = owner(identity, false) else {
            return;
        };
        let mut by_agent = BTreeMap::<_, Vec<&mut TraceOutcome>>::new();
        for summary in summaries {
            if !owner.scope.is_empty()
                && summary
                    .owner
                    .as_ref()
                    .is_none_or(|trace_owner| trace_owner.team_id != owner.scope)
            {
                continue;
            }
            if let [agent] = summary.agent_names.as_slice()
                && !summary.outcomes.is_empty()
            {
                by_agent
                    .entry(agent.as_str())
                    .or_default()
                    .extend(&mut summary.outcomes);
            }
        }
        let mut remaining = 2;
        let _ = tokio::time::timeout(Duration::from_secs(3), async {
            for (agent, outcomes) in by_agent.into_iter().take(CONNECTIONS_PER_READ) {
                self.enrich_agent(&owner.scope, agent, outcomes, &mut remaining)
                    .await;
            }
        })
        .await;
    }

    async fn enrich_agent(
        &self,
        scope: &str,
        agent: &str,
        outcomes: Vec<&mut TraceOutcome>,
        remaining: &mut usize,
    ) {
        let Ok(Some(connection)) = self.app.store.connection(scope, agent).await else {
            return;
        };
        let scope_hash = Sha256::digest(format!("{scope}\0{agent}"));
        let key = format!(
            "github-pull-outcomes/{scope_hash:x}/{}",
            connection.repository_id
        );
        let Ok(snapshot) = self.app.store.0.read(&key).await else {
            return;
        };
        let mut cache = serde_json::from_value::<BTreeMap<u32, Cached>>(snapshot.value.clone())
            .unwrap_or_default();
        let now = Utc::now().timestamp();
        cache.retain(|_, entry| entry.expires > now);
        let mut changed = false;
        for outcome in outcomes {
            let TraceOutcome::Pr {
                repo,
                number,
                state,
                merged_at,
                ..
            } = outcome;
            if !repo.eq_ignore_ascii_case(&connection.repository) {
                continue;
            }
            if !cache.contains_key(number)
                && *remaining > 0
                && self.admission.admit(Instant::now()).is_ok()
            {
                *remaining -= 1;
                let pull = tokio::time::timeout(
                    Duration::from_secs(1),
                    self.read_pull(scope, &connection, *number),
                )
                .await
                .ok()
                .and_then(Result::ok);
                let expires = now
                    + if pull.is_some() {
                        CACHE_SECONDS
                    } else {
                        FAILURE_SECONDS
                    };
                cache.insert(*number, Cached { expires, pull });
                changed = true;
            }
            if let Some(pull) = cache.get(number).and_then(|entry| entry.pull.as_ref()) {
                *state = Some(pull.state);
                *merged_at = pull.merged_at.map(|time| time.to_rfc3339());
            }
        }
        if changed {
            while cache.len() > MAX_CACHE_ENTRIES {
                let Some(number) = cache
                    .iter()
                    .min_by_key(|(_, entry)| entry.expires)
                    .map(|(id, _)| *id)
                else {
                    break;
                };
                cache.remove(&number);
            }
            if let Ok(value) = serde_json::to_value(cache) {
                let _ = self
                    .app
                    .store
                    .0
                    .commit(vec![Change {
                        previous: snapshot,
                        value,
                    }])
                    .await;
            }
        }
    }

    async fn read_pull(
        &self,
        scope: &str,
        connection: &Connection,
        number: u32,
    ) -> Result<Pull, GitHubError> {
        if let Some(remote) = &self.app.settings.remote {
            let credentials = remote::credentials(&self.app, scope, &connection.agent)
                .await?
                .ok_or(GitHubError::Forbidden)?;
            return remote.pull(&credentials, number).await;
        }
        let github = self
            .app
            .settings
            .github
            .as_ref()
            .ok_or(GitHubError::NotConfigured)?;
        fetch(github, connection, number).await
    }
}
