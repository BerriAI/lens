use std::time::Duration;

use lens_contract::agent_config::Label;
use redis::AsyncCommands;

pub(super) struct Invalidation(Option<redis::Client>);

impl Invalidation {
    pub(super) fn from_env() -> Self {
        let client = std::env::var("LENS_PROMPT_REDIS_URL").ok().and_then(|url| {
            redis::Client::open(url)
                .inspect_err(|_| {
                    tracing::warn!(
                        "Invalid LENS_PROMPT_REDIS_URL; prompt cache invalidation is disabled"
                    );
                })
                .ok()
        });
        Self(client)
    }

    pub(super) async fn publish(&self, config_id: &str, label: Label) {
        let Some(client) = &self.0 else { return };
        let label = match label {
            Label::Production => "production",
            Label::Staging => "staging",
        };
        let key = format!("lens:prompt-generation:{config_id}:{label}");
        let generation = uuid::Uuid::new_v4().simple().to_string();
        let result = tokio::time::timeout(Duration::from_millis(250), async {
            let mut connection = client.get_multiplexed_async_connection().await?;
            connection.set_ex::<_, _, ()>(key, generation, 3600).await
        })
        .await;
        if !matches!(result, Ok(Ok(()))) {
            tracing::warn!(
                "Could not invalidate the gateway prompt cache; cached revisions will expire"
            );
        }
    }
}
