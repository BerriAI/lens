//! Persistent workspace-level analysis policy shared by API and background jobs.
use crate::{Error, state::ClickHouseState};
use serde::{Deserialize, Serialize};

pub const POLICY: &str = "workspace/analysis-mode";
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    #[default]
    Unconfigured,
    Developer,
    Company,
    Both,
}
impl Mode {
    pub fn developer(self) -> bool {
        matches!(self, Self::Developer | Self::Both)
    }
    pub fn company(self) -> bool {
        matches!(self, Self::Company | Self::Both)
    }
}
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Policy {
    pub mode: Mode,
    pub company_since_ms: i64,
}
pub async fn policy(store: &ClickHouseState) -> Result<Policy, Error> {
    let snapshot = store.read(POLICY).await?;
    // Older installations and standalone worker libraries predate workspace setup.
    if snapshot.value.is_null() {
        return Ok(Policy {
            mode: Mode::Developer,
            company_since_ms: 0,
        });
    }
    serde_json::from_value(snapshot.value).map_err(|_| Error::InvalidState)
}
pub async fn developer(store: &ClickHouseState) -> bool {
    policy(store).await.is_ok_and(|p| p.mode.developer())
}
