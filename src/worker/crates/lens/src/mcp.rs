use futures_util::future::BoxFuture;
use lens_contract::investigations::{Public, Scope};
use lens_investigations::{LensRepository, can_access};
use lens_server::tracing::{AdminRead, AdminReads, McpAnalysisError as Error};
use litellm_storage_clickhouse::{
    investigations::Investigations, signals::Signals, state::ClickHouseState,
};
use serde_json::{Value, json, to_value};

use crate::{gateway::Models, reports};

pub(crate) struct Reads {
    pub store: ClickHouseState,
    pub investigations: Investigations,
    pub signals: Signals,
    pub models: Models,
}

impl AdminReads for Reads {
    fn read(&self, request: AdminRead) -> BoxFuture<'_, Result<Value, Error>> {
        Box::pin(async move {
            let scope = Scope {
                all_teams: true,
                ..Default::default()
            };
            let unavailable = |_| Error::Unavailable;
            let serialized = match request {
                AdminRead::ListFindings { investigation_id } => {
                    let lenses = match investigation_id {
                        Some(id) => vec![
                            self.investigations
                                .get(&id)
                                .await
                                .map_err(unavailable)?
                                .filter(|lens| can_access(&scope, &lens.scope))
                                .ok_or(Error::NotFound("Investigation"))?,
                        ],
                        None => self
                            .investigations
                            .lenses(&scope)
                            .await
                            .map_err(unavailable)?,
                    };
                    let findings: Vec<_> = lenses
                        .iter()
                        .flat_map(|lens| {
                            lens.findings.iter().map(|finding| {
                                json!({
                                    "investigation_id": lens.id,
                                    "finding_id": finding.id,
                                    "title": finding.title,
                                    "kind": finding.kind,
                                    "priority": finding.priority,
                                    "status": finding.status,
                                })
                            })
                        })
                        .collect();
                    Ok(json!({"findings":findings}))
                }
                AdminRead::Finding {
                    investigation_id,
                    finding_id,
                } => {
                    let lens = self
                        .investigations
                        .get(&investigation_id)
                        .await
                        .map_err(unavailable)?
                        .filter(|lens| can_access(&scope, &lens.scope))
                        .ok_or(Error::NotFound("Investigation"))?;
                    let finding = lens
                        .findings
                        .iter()
                        .find(|finding| finding.id == finding_id)
                        .ok_or(Error::NotFound("Finding"))?;
                    to_value(Public(finding))
                }
                AdminRead::TraceSignals(trace) => {
                    let signals = lens_server::signals::read_trace_signals(&self.signals, &[trace])
                        .await
                        .map_err(|_| Error::Unavailable)?;
                    to_value(signals.first())
                }
                AdminRead::ListReports => to_value(
                    reports::list_reports(&self.store, &self.models)
                        .await
                        .map_err(|_| Error::Unavailable)?,
                ),
                AdminRead::Report { report_id } => {
                    to_value(reports::get_report(&self.store, &report_id).await.map_err(
                        |error| {
                            if matches!(error, reports::Error::NotFound) {
                                Error::NotFound("Report")
                            } else {
                                Error::Unavailable
                            }
                        },
                    )?)
                }
            };
            serialized.map_err(|_| Error::Unavailable)
        })
    }
}
