use super::{Provenance, Row, Source};
use chrono::{DateTime, Days, NaiveDate, Utc};
use opentelemetry_proto::tonic::{
    collector::{logs::v1::ExportLogsServiceRequest, metrics::v1::ExportMetricsServiceRequest},
    common::v1::{KeyValue, any_value::Value},
    metrics::v1::{AggregationTemporality, metric::Data, number_data_point},
    resource::v1::Resource,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Event {
    pub row: Row,
    pub kind: Kind,
    pub usage_event_id: Option<String>,
    pub bot_id: Option<String>,
    pub turn_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Metric,
    Tool,
    Request,
    RequestError,
    Correction,
    Success,
    Error,
    Cancelled,
}

impl Kind {
    pub fn outcome(self) -> Option<&'static str> {
        match self {
            Self::Success => Some("success"),
            Self::Error => Some("error"),
            Self::Cancelled => Some("cancelled"),
            _ => None,
        }
    }
}

fn attr<'a>(attrs: &'a [KeyValue], key: &str) -> Option<&'a Value> {
    attrs
        .iter()
        .find(|attr| attr.key == key)?
        .value
        .as_ref()?
        .value
        .as_ref()
}

fn string<'a>(attrs: &'a [KeyValue], key: &str) -> Option<&'a str> {
    match attr(attrs, key)? {
        Value::StringValue(value) => Some(value),
        _ => None,
    }
}

fn identifier(attrs: &[KeyValue], key: &str) -> Option<String> {
    let value = string(attrs, key)?;
    (!value.is_empty()
        && value.len() <= 256
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b":_.-".contains(&c)))
    .then(|| value.to_owned())
}

fn int(attrs: &[KeyValue], key: &str) -> Option<i64> {
    match attr(attrs, key)? {
        Value::IntValue(value) => Some(*value),
        _ => None,
    }
}

fn resource(resource: Option<&Resource>) -> Option<&[KeyValue]> {
    let attrs = &resource?.attributes;
    (string(attrs, "service.name") == Some("cursor")
        && string(attrs, "cursor.surface") == Some("grok_bot")
        && int(attrs, "cursor.team.id").is_some())
    .then_some(attrs)
}

fn row(attrs: &[KeyValue], timestamp: u64, id: String, provenance: Provenance) -> Option<Row> {
    let bucket = DateTime::<Utc>::from_timestamp_nanos(timestamp.try_into().ok()?).date_naive();
    let mut row = Row::new(Source::GrokBotNative, bucket, id);
    row.team = int(attrs, "cursor.team.id").map(|id| id.to_string());
    row.member = int(attrs, "cursor.user.id").map(|id| id.to_string());
    row.provenance = provenance;
    Some(row)
}

pub(super) fn logs(request: ExportLogsServiceRequest, provenance: Provenance) -> Vec<Event> {
    let mut events = Vec::new();
    for group in request.resource_logs {
        let Some(resource) = resource(group.resource.as_ref()) else {
            continue;
        };
        for scope in group.scope_logs {
            if !scope
                .scope
                .is_some_and(|scope| scope.name == "cursor.telemetry")
            {
                continue;
            }
            for log in scope.log_records {
                if log.event_name.starts_with("cursor.conversation.") {
                    continue;
                }
                let attrs = &log.attributes;
                let Some(Value::StringValue(body)) = log.body.and_then(|body| body.value) else {
                    continue;
                };
                let kind = match body.as_str() {
                    "grok_bot_tool_result" => Kind::Tool,
                    "api_request" => Kind::Request,
                    "api_error" => Kind::RequestError,
                    "api_correction_not_billed_errored"
                    | "api_correction_not_billed_aborted_before_timeout" => Kind::Correction,
                    "grok_bot_routine_run" => {
                        match string(attrs, "cursor.grok_bot.routine_run.outcome") {
                            Some("success") => Kind::Success,
                            Some("error") => Kind::Error,
                            Some("cancelled") => Kind::Cancelled,
                            _ => continue,
                        }
                    }
                    _ => continue,
                };
                let Some(id) = identifier(attrs, "cursor.event.id") else {
                    continue;
                };
                let Some(mut row) = row(resource, log.time_unix_nano, id, provenance) else {
                    continue;
                };
                if kind == Kind::Tool {
                    row.task_category = identifier(attrs, "cursor.tool.name");
                    if row.task_category.is_none() {
                        continue;
                    }
                }
                let usage_event_id = identifier(attrs, "cursor.usage_event.id");
                if kind == Kind::Correction && usage_event_id.is_none() {
                    continue;
                }
                events.push(Event {
                    row,
                    kind,
                    usage_event_id,
                    bot_id: identifier(attrs, "cursor.conversation.id"),
                    turn_id: identifier(attrs, "cursor.grok_bot.turn.id"),
                });
            }
        }
    }
    events
}

pub(super) fn metrics(request: ExportMetricsServiceRequest, provenance: Provenance) -> Vec<Event> {
    let mut events = Vec::new();
    for group in request.resource_metrics {
        let Some(resource) = resource(group.resource.as_ref()) else {
            continue;
        };
        for scope in group.scope_metrics {
            if !scope
                .scope
                .is_some_and(|scope| scope.name == "cursor.telemetry")
            {
                continue;
            }
            for metric in scope.metrics {
                if metric.name != "cursor.cost.usage" || metric.unit != "USD" {
                    continue;
                }
                let Some(Data::Sum(sum)) = metric.data else {
                    continue;
                };
                if sum.aggregation_temporality != AggregationTemporality::Delta as i32
                    || !sum.is_monotonic
                {
                    continue;
                }
                for point in sum.data_points {
                    if point.flags != 0
                        || string(&point.attributes, "cursor.api.status") != Some("success")
                    {
                        continue;
                    }
                    let Some(number_data_point::Value::AsDouble(value)) = point.value else {
                        continue;
                    };
                    if !value.is_finite() || value <= 0.0 {
                        continue;
                    }
                    let mut dimensions: Vec<_> = resource.iter().chain(&point.attributes).collect();
                    dimensions.sort_by(|a, b| a.key.cmp(&b.key));
                    use sha2::{Digest, Sha256};
                    let id = format!(
                        "metric:{:x}",
                        Sha256::digest(format!(
                            "{dimensions:?}:{}:{}:{value}",
                            point.start_time_unix_nano, point.time_unix_nano
                        ))
                    );
                    let Some(mut row) = row(resource, point.time_unix_nano, id, provenance) else {
                        continue;
                    };
                    row.spend_usd = Some(value);
                    events.push(Event {
                        row,
                        kind: Kind::Metric,
                        usage_event_id: None,
                        bot_id: None,
                        turn_id: None,
                    });
                }
            }
        }
    }
    events
}

pub(super) fn fixture(start: NaiveDate) -> Vec<Event> {
    use opentelemetry_proto::tonic::{
        common::v1::{AnyValue, InstrumentationScope},
        logs::v1::{LogRecord, ResourceLogs, ScopeLogs},
        metrics::v1::{Metric, NumberDataPoint, ResourceMetrics, ScopeMetrics, Sum},
    };
    use prost::Message;
    let key = |key: &str, value| KeyValue {
        key: key.into(),
        value: Some(AnyValue { value: Some(value) }),
        ..Default::default()
    };
    let str_key = |name: &str, value: &str| key(name, Value::StringValue(value.into()));
    let resource = |team| Resource {
        attributes: vec![
            str_key("service.name", "cursor"),
            str_key("cursor.surface", "grok_bot"),
            key("cursor.team.id", Value::IntValue(team)),
        ],
        ..Default::default()
    };
    let scope = InstrumentationScope {
        name: "cursor.telemetry".into(),
        version: "0.1.0".into(),
        ..Default::default()
    };
    let time = |day| {
        (start + Days::new(day))
            .and_hms_opt(12, 0, 0)
            .unwrap()
            .and_utc()
            .timestamp_nanos_opt()
            .unwrap() as u64
    };
    let log = |id: &str, event: &str, day, attrs: Vec<KeyValue>| {
        let mut attributes = vec![
            str_key(
                "cursor.event.id",
                &format!("customer-telemetry:v1:fixture:{id}"),
            ),
            str_key("cursor.conversation.id", "fixture-bot"),
            str_key("cursor.grok_bot.turn.id", "fixture-turn"),
        ];
        attributes.extend(attrs);
        LogRecord {
            time_unix_nano: time(day),
            body: Some(AnyValue {
                value: Some(Value::StringValue(event.into())),
            }),
            attributes,
            ..Default::default()
        }
    };
    let corrected = || vec![str_key("cursor.usage_event.id", "fixture-aborted")];
    let tool = |id, name, day| {
        log(
            id,
            "grok_bot_tool_result",
            day,
            vec![
                str_key("cursor.tool.name", name),
                str_key("cursor.grok_bot.tool_result.outcome", "success"),
                key(
                    "cursor.grok_bot.tool_result.duration_ms",
                    Value::IntValue(10),
                ),
            ],
        )
    };
    let mut shell = tool("shell", "shell", 2);
    shell.attributes.push(str_key(
        "cursor.grok_bot.shell.command",
        "private fixture command",
    ));
    let group = |team, log_records| ResourceLogs {
        resource: Some(resource(team)),
        scope_logs: vec![ScopeLogs {
            scope: Some(scope.clone()),
            log_records,
            ..Default::default()
        }],
        ..Default::default()
    };
    let log_request = ExportLogsServiceRequest {
        resource_logs: vec![
            group(
                101,
                vec![
                    tool("read", "read", 0),
                    tool("search", "web_search", 2),
                    log(
                        "request",
                        "api_request",
                        0,
                        vec![str_key("cursor.usage_event.id", "fixture-request")],
                    ),
                    log("aborted", "api_request", 0, corrected()),
                    log(
                        "correction",
                        "api_correction_not_billed_aborted_before_timeout",
                        1,
                        corrected(),
                    ),
                    log(
                        "routine",
                        "grok_bot_routine_run",
                        2,
                        vec![
                            str_key("cursor.grok_bot.provenance", "server"),
                            str_key("cursor.grok_bot.initiated_by", "routine"),
                            str_key("cursor.grok_bot.routine.id", "fixture-routine"),
                            str_key("cursor.grok_bot.routine_run.id", "fixture-run"),
                            str_key("cursor.grok_bot.routine_run.outcome", "success"),
                            str_key("cursor.grok_bot.routine_run.trigger", "schedule"),
                            key(
                                "cursor.grok_bot.routine_run.duration_ms",
                                Value::IntValue(100),
                            ),
                        ],
                    ),
                    LogRecord {
                        event_name: "cursor.conversation.user_message".into(),
                        ..log(
                            "fixture-content-event",
                            "private fixture message",
                            0,
                            vec![],
                        )
                    },
                ],
            ),
            group(202, vec![shell, tool("task", "task", 3)]),
        ],
    };
    let point = |status, value| NumberDataPoint {
        time_unix_nano: time(0),
        start_time_unix_nano: time(0) - 1_000_000_000,
        attributes: vec![str_key("cursor.api.status", status)],
        value: Some(number_data_point::Value::AsDouble(value)),
        ..Default::default()
    };
    let metric_request = ExportMetricsServiceRequest {
        resource_metrics: vec![ResourceMetrics {
            resource: Some(resource(101)),
            scope_metrics: vec![ScopeMetrics {
                scope: Some(scope),
                metrics: vec![Metric {
                    name: "cursor.cost.usage".into(),
                    unit: "USD".into(),
                    data: Some(Data::Sum(Sum {
                        data_points: vec![point("success", 3.5), point("aborted", 7.0)],
                        aggregation_temporality: AggregationTemporality::Delta as i32,
                        is_monotonic: true,
                    })),
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        }],
    };
    let mut events = logs(
        ExportLogsServiceRequest::decode(log_request.encode_to_vec().as_slice()).unwrap(),
        Provenance::Simulated,
    );
    events.extend(metrics(
        ExportMetricsServiceRequest::decode(metric_request.encode_to_vec().as_slice()).unwrap(),
        Provenance::Simulated,
    ));
    events
}
