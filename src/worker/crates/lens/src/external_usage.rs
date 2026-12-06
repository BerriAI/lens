use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, Method, StatusCode},
    routing::{get, post},
};
use chrono::{DateTime, Days, NaiveDate, Utc};
use lens_auth::Authentication;
use lens_contract::auth::Role;
use litellm_storage_clickhouse::{
    sessions::Sessions,
    state::{Change, ClickHouseState},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

mod grok;

const SNAPSHOT: &str = "external-usage/prototype-v1";
const PROTOBUF: &str = "application/x-protobuf";

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
enum Source {
    GrokBotNative,
    XaiApi,
    OpenaiDotsNative,
    OpenaiApi,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum UsageKind {
    NativeSubscription,
    Api,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Provenance {
    Real,
    Simulated,
}

impl Source {
    fn usage_kind(self) -> UsageKind {
        match self {
            Self::GrokBotNative | Self::OpenaiDotsNative => UsageKind::NativeSubscription,
            Self::XaiApi | Self::OpenaiApi => UsageKind::Api,
        }
    }

    fn provenance(self) -> Provenance {
        match self {
            Self::GrokBotNative | Self::OpenaiDotsNative => Provenance::Simulated,
            Self::XaiApi | Self::OpenaiApi => Provenance::Real,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Row {
    source: Source,
    usage_kind: UsageKind,
    bucket: NaiveDate,
    team: Option<String>,
    member: Option<String>,
    spend_usd: Option<f64>,
    subscription_usage_units: Option<u64>,
    task_category: Option<String>,
    provenance: Provenance,
    source_row_id: String,
}

impl Row {
    fn new(source: Source, bucket: NaiveDate, source_row_id: String) -> Self {
        Self {
            source,
            usage_kind: source.usage_kind(),
            bucket,
            team: None,
            member: None,
            spend_usd: None,
            subscription_usage_units: None,
            task_category: None,
            provenance: source.provenance(),
            source_row_id,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Delivery {
    Pending,
    Claimed,
    Delivered,
    Unconfirmed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Alert {
    id: String,
    source: Source,
    period_start: NaiveDate,
    period_end: NaiveDate,
    threshold_usd: Option<f64>,
    spend_usd: Option<f64>,
    routine_outcome: Option<String>,
    provenance: Provenance,
    status: Delivery,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Snapshot {
    period_start: Option<NaiveDate>,
    period_end: Option<NaiveDate>,
    rows: Vec<Row>,
    alerts: Vec<Alert>,
    openai_status: Option<String>,
    xai_status: Option<String>,
    grok_live: bool,
    grok_requests: Vec<grok::Event>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    grok_events: BTreeMap<String, grok::Event>,
}

impl Snapshot {
    fn public(mut self) -> Self {
        self.grok_events.clear();
        self
    }

    fn ingest_grok(&mut self, events: Vec<grok::Event>, can_deliver: bool) {
        for event in events {
            let id = &event.row.source_row_id;
            if let Some(outcome) = event.kind.outcome().filter(|_| can_deliver) {
                let id = format!("grok_routine:{id}");
                if !self.alerts.iter().any(|alert| alert.id == id) {
                    self.alerts.push(Alert {
                        id,
                        source: Source::GrokBotNative,
                        period_start: event.row.bucket,
                        period_end: event.row.bucket + Days::new(1),
                        threshold_usd: None,
                        spend_usd: None,
                        routine_outcome: Some(outcome.into()),
                        provenance: event.row.provenance,
                        status: Delivery::Pending,
                    });
                }
            }
            self.grok_events
                .entry(format!("{:?}:{id}", event.row.provenance))
                .or_insert(event);
        }
    }

    fn refresh_grok(&mut self, end: NaiveDate) {
        use grok::Kind;
        let start = end - Days::new(7);
        self.rows.retain(|row| row.source != Source::GrokBotNative);
        self.grok_events
            .retain(|_, event| event.row.bucket >= start - Days::new(7));
        let provenance = if self.grok_live {
            Provenance::Real
        } else {
            Provenance::Simulated
        };
        let events = self
            .grok_events
            .values()
            .filter(|event| event.row.provenance == provenance);
        let corrected: std::collections::BTreeSet<_> = events
            .clone()
            .filter(|event| event.kind == Kind::Correction)
            .filter_map(|event| {
                Some((event.row.team.as_deref()?, event.usage_event_id.as_deref()?))
            })
            .collect();
        self.grok_requests.clear();
        for event in events.filter(|event| start <= event.row.bucket && event.row.bucket <= end) {
            match event.kind {
                Kind::Metric | Kind::Tool => self.rows.push(event.row.clone()),
                Kind::Request | Kind::RequestError
                    if !event
                        .row
                        .team
                        .as_deref()
                        .zip(event.usage_event_id.as_deref())
                        .is_some_and(|key| corrected.contains(&key)) =>
                {
                    self.grok_requests.push(event.clone())
                }
                _ => {}
            }
        }
    }

    fn apply(&mut self, start: NaiveDate, end: NaiveDate, rows: Vec<Row>, can_deliver: bool) {
        self.period_start = Some(start);
        self.period_end = Some(end);
        self.rows = rows
            .into_iter()
            .map(|row| ((row.source, row.source_row_id.clone()), row))
            .collect::<BTreeMap<_, _>>()
            .into_values()
            .collect();
        if !can_deliver {
            return;
        }
        let source = Source::OpenaiApi;
        if let Some(spend) = measured_spend(&self.rows, source).filter(|spend| spend.is_finite()) {
            let previous = self.alerts.iter().find(|event| {
                event.source == source && event.period_start == start && event.period_end == end
            });
            let threshold = previous
                .and_then(|event| event.threshold_usd)
                .unwrap_or(spend / 2.0);
            if threshold > 0.0 && spend >= threshold {
                let id = format!("{source:?}:{start}:{end}:{threshold}");
                if !self.alerts.iter().any(|event| event.id == id) {
                    self.alerts.push(Alert {
                        id,
                        source,
                        period_start: start,
                        period_end: end,
                        threshold_usd: Some(threshold),
                        spend_usd: Some(spend),
                        routine_outcome: None,
                        provenance: source.provenance(),
                        status: Delivery::Pending,
                    });
                }
            }
        }
    }
}

fn measured_spend(rows: &[Row], source: Source) -> Option<f64> {
    rows.iter()
        .filter(|row| row.source == source)
        .filter_map(|row| row.spend_usd)
        .reduce(|a, b| a + b)
}

struct Prototype {
    auth: Arc<Authentication<Sessions>>,
    store: ClickHouseState,
    client: reqwest::Client,
    receiver: Option<String>,
    grok_token: Option<String>,
    write_lock: tokio::sync::Mutex<()>,
}

pub(super) fn router(auth: Arc<Authentication<Sessions>>) -> Result<Option<Router>, crate::Error> {
    if std::env::var("LENS_EXTERNAL_USAGE_PROTOTYPE").as_deref() != Ok("1") {
        return Ok(None);
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build()?;
    let receiver = std::env::var("LENS_EXTERNAL_USAGE_RECEIVER_PORT")
        .ok()
        .and_then(|port| port.parse::<u16>().ok())
        .filter(|port| *port != 0)
        .map(|port| format!("http://127.0.0.1:{port}/threshold"));
    Ok(Some(
        Router::new()
            .route("/lens/admin/external-usage", get(read).post(sync))
            .route("/lens/external-usage/grok/v1/logs", post(ingest_logs))
            .route("/lens/external-usage/grok/v1/metrics", post(ingest_metrics))
            .with_state(Arc::new(Prototype {
                store: auth.sessions.0.clone(),
                auth,
                client,
                receiver,
                grok_token: std::env::var("LENS_EXTERNAL_USAGE_GROK_TOKEN")
                    .ok()
                    .filter(|token| !token.is_empty()),
                write_lock: tokio::sync::Mutex::new(()),
            })),
    ))
}

#[derive(Debug, thiserror::Error)]
enum Error {
    #[error("External usage sync does not accept a request body")]
    Body,
    #[error("Invalid OTLP protobuf")]
    Otlp,
    #[error("Expected application/x-protobuf")]
    MediaType,
    #[error("Authentication required")]
    Authentication,
    #[error("Only proxy administrators can access external usage")]
    Forbidden,
    #[error("External usage storage unavailable")]
    Storage(#[from] litellm_storage_clickhouse::Error),
    #[error("External usage data could not be decoded")]
    Json(#[from] serde_json::Error),
}

impl axum::response::IntoResponse for Error {
    fn into_response(self) -> axum::response::Response {
        let status = match self {
            Self::Body | Self::Otlp => StatusCode::BAD_REQUEST,
            Self::MediaType => StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Self::Authentication => StatusCode::UNAUTHORIZED,
            Self::Forbidden => StatusCode::FORBIDDEN,
            Self::Storage(litellm_storage_clickhouse::Error::StateConflict) => StatusCode::CONFLICT,
            _ => StatusCode::SERVICE_UNAVAILABLE,
        };
        (
            status,
            Json(serde_json::json!({"detail": self.to_string()})),
        )
            .into_response()
    }
}

fn decode(value: serde_json::Value) -> Result<Snapshot, Error> {
    if value.is_null() {
        return Ok(Snapshot::default());
    }
    let mut snapshot: Snapshot = serde_json::from_value(value)?;
    snapshot
        .alerts
        .retain(|alert| alert.source != Source::GrokBotNative || alert.routine_outcome.is_some());
    Ok(snapshot)
}

impl Prototype {
    async fn authorize(&self, headers: &HeaderMap, method: &Method) -> Result<(), Error> {
        let identity = lens_server::auth::identity(&self.auth, headers, method)
            .await
            .map_err(|_| Error::Authentication)?;
        if identity.user_role != Role::ProxyAdmin {
            return Err(Error::Forbidden);
        }
        Ok(())
    }

    async fn deliver(&self, receiver: &str) -> Result<Snapshot, Error> {
        loop {
            let previous = self.store.read(SNAPSHOT).await?;
            let mut snapshot = decode(previous.value.clone())?;
            let Some(event) = snapshot
                .alerts
                .iter_mut()
                .find(|event| event.status == Delivery::Pending)
            else {
                return Ok(snapshot);
            };
            event.status = Delivery::Claimed;
            let event = event.clone();
            self.store
                .commit(vec![Change {
                    previous,
                    value: serde_json::to_value(snapshot)?,
                }])
                .await?;
            let delivered = self
                .client
                .post(receiver)
                .header("Idempotency-Key", &event.id)
                .json(&event)
                .send()
                .await
                .is_ok_and(|response| response.status().is_success());
            loop {
                let previous = self.store.read(SNAPSHOT).await?;
                let mut snapshot = decode(previous.value.clone())?;
                let Some(saved) = snapshot
                    .alerts
                    .iter_mut()
                    .find(|saved| saved.id == event.id)
                else {
                    break;
                };
                saved.status = if delivered {
                    Delivery::Delivered
                } else {
                    Delivery::Unconfirmed
                };
                match self
                    .store
                    .commit(vec![Change {
                        previous,
                        value: serde_json::to_value(snapshot)?,
                    }])
                    .await
                {
                    Err(litellm_storage_clickhouse::Error::StateConflict) => continue,
                    result => {
                        result?;
                        break;
                    }
                }
            }
        }
    }
}

async fn read(
    State(app): State<Arc<Prototype>>,
    headers: HeaderMap,
) -> Result<Json<Snapshot>, Error> {
    app.authorize(&headers, &Method::GET).await?;
    let mut snapshot = decode(app.store.read(SNAPSHOT).await?.value)?;
    snapshot.grok_live = app.grok_token.is_some();
    snapshot.refresh_grok(Utc::now().date_naive());
    Ok(Json(snapshot.public()))
}

async fn ingest_logs(
    State(app): State<Arc<Prototype>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<axum::response::Response, Error> {
    app.ingest_otlp(headers, body, grok::logs).await
}

async fn ingest_metrics(
    State(app): State<Arc<Prototype>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<axum::response::Response, Error> {
    app.ingest_otlp(headers, body, grok::metrics).await
}

impl Prototype {
    async fn ingest_otlp<T: prost::Message + Default>(
        &self,
        headers: HeaderMap,
        body: Bytes,
        normalize: fn(T, Provenance) -> Vec<grok::Event>,
    ) -> Result<axum::response::Response, Error> {
        use axum::response::IntoResponse;
        use subtle::ConstantTimeEq;
        let bearer = headers
            .get("authorization")
            .and_then(|value| value.as_bytes().strip_prefix(b"Bearer "));
        if !self
            .grok_token
            .as_ref()
            .zip(bearer)
            .is_some_and(|(expected, received)| bool::from(expected.as_bytes().ct_eq(received)))
        {
            return Err(Error::Authentication);
        }
        if headers
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(';').next())
            != Some(PROTOBUF)
        {
            return Err(Error::MediaType);
        }
        let events = normalize(T::decode(body).map_err(|_| Error::Otlp)?, Provenance::Real);
        if !events.is_empty() {
            let _guard = self.write_lock.lock().await;
            let previous = self.store.read(SNAPSHOT).await?;
            let mut snapshot = decode(previous.value.clone())?;
            snapshot.grok_live = true;
            snapshot.ingest_grok(events, self.receiver.is_some());
            snapshot.refresh_grok(Utc::now().date_naive());
            self.store
                .commit(vec![Change {
                    previous,
                    value: serde_json::to_value(snapshot)?,
                }])
                .await?;
            if let Some(receiver) = self.receiver.as_deref() {
                self.deliver(receiver).await?;
            }
        }
        Ok(([(axum::http::header::CONTENT_TYPE, PROTOBUF)], Bytes::new()).into_response())
    }
}

async fn sync(
    State(app): State<Arc<Prototype>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Snapshot>, Error> {
    app.authorize(&headers, &Method::POST).await?;
    if !body.is_empty() {
        return Err(Error::Body);
    }
    let end = Utc::now().date_naive();
    let start = end - Days::new(7);
    let (openai, xai) = tokio::join!(openai(&app.client, start, end), xai(&app.client, start));
    let mut rows = fixtures(start)?;
    let openai_status = match openai {
        Ok(openai) => {
            let has_spend = measured_spend(&openai, Source::OpenaiApi).is_some();
            rows.extend(openai);
            if has_spend {
                "Read-only costs sync succeeded"
            } else {
                "OpenAI returned no measured USD for this period"
            }
        }
        Err(reason) => reason,
    };
    let xai_status = match xai {
        Ok(row) => {
            rows.push(row);
            "Authenticated model probe succeeded. Billing requires a separate Management API key."
        }
        Err(reason) => reason,
    };
    let _guard = app.write_lock.lock().await;
    let previous = app.store.read(SNAPSHOT).await?;
    let mut snapshot = decode(previous.value.clone())?;
    snapshot.grok_live = app.grok_token.is_some();
    snapshot.apply(start, end, rows, app.receiver.is_some());
    if !snapshot.grok_live {
        snapshot
            .grok_events
            .retain(|_, event| event.row.provenance != Provenance::Simulated);
        snapshot.ingest_grok(grok::fixture(start), app.receiver.is_some());
    }
    snapshot.refresh_grok(end);
    snapshot.openai_status = Some(openai_status.to_owned());
    snapshot.xai_status = Some(xai_status.to_owned());
    app.store
        .commit(vec![Change {
            previous,
            value: serde_json::to_value(&snapshot)?,
        }])
        .await?;
    match app.receiver.as_deref() {
        Some(receiver) => Ok(Json(app.deliver(receiver).await?.public())),
        None => Ok(Json(snapshot.public())),
    }
}

#[derive(Deserialize)]
struct Costs {
    data: Vec<CostBucket>,
    has_more: bool,
    next_page: Option<String>,
}

#[derive(Deserialize)]
struct CostBucket {
    start_time: i64,
    results: Vec<CostResult>,
}

#[derive(Deserialize)]
struct CostResult {
    amount: Amount,
}

#[derive(Deserialize)]
struct Amount {
    currency: String,
    value: f64,
}

async fn vendor_json<T: DeserializeOwned>(
    request: reqwest::RequestBuilder,
) -> Result<T, &'static str> {
    request
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| "Vendor read failed")?
        .json()
        .await
        .map_err(|_| "Vendor response could not be decoded")
}

async fn openai(
    client: &reqwest::Client,
    start: NaiveDate,
    end: NaiveDate,
) -> Result<Vec<Row>, &'static str> {
    let key =
        std::env::var("OPENAI_ADMIN_KEY").map_err(|_| "OpenAI org Admin key is not configured")?;
    let epoch = |date: NaiveDate| date.and_time(chrono::NaiveTime::MIN).and_utc().timestamp();
    let mut rows = Vec::new();
    let mut page = None;
    for _ in 0..7 {
        let request = client
            .get("https://api.openai.com/v1/organization/costs")
            .bearer_auth(&key)
            .query(&[
                ("start_time", epoch(start)),
                ("end_time", epoch(end)),
                ("limit", 7),
            ])
            .query(&[("bucket_width", "1d")]);
        let request = if let Some(page) = &page {
            request.query(&[("page", page)])
        } else {
            request
        };
        let costs: Costs = vendor_json(request).await?;
        for bucket in costs.data {
            let date = DateTime::from_timestamp(bucket.start_time, 0)
                .map(|timestamp| timestamp.date_naive())
                .filter(|date| start <= *date && *date < end)
                .ok_or("Unexpected OpenAI cost bucket")?;
            let mut row = Row::new(Source::OpenaiApi, date, format!("org:{date}"));
            row.spend_usd = bucket
                .results
                .iter()
                .all(|result| result.amount.currency.eq_ignore_ascii_case("usd"))
                .then(|| {
                    bucket
                        .results
                        .iter()
                        .map(|result| result.amount.value)
                        .reduce(|a, b| a + b)
                })
                .flatten();
            rows.push(row);
        }
        if !costs.has_more {
            return Ok(rows);
        }
        page = Some(costs.next_page.ok_or("OpenAI pagination token missing")?);
    }
    Err("OpenAI returned too many pages")
}

async fn xai(client: &reqwest::Client, date: NaiveDate) -> Result<Row, &'static str> {
    let key = std::env::var("XAI_API_KEY").map_err(|_| "xAI inference key is not configured")?;
    let response = client
        .get("https://api.x.ai/v1/models")
        .bearer_auth(key)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|_| "xAI read-only model probe failed")?;
    drop(response);
    Ok(Row::new(
        Source::XaiApi,
        date,
        format!("model-probe:{date}"),
    ))
}

#[derive(Deserialize)]
struct DotsFixture {
    data: Vec<DotDay>,
}

#[derive(Deserialize)]
struct DotDay {
    client_id: String,
    date: NaiveDate,
    daily_active_users: u64,
}

fn fixtures(start: NaiveDate) -> Result<Vec<Row>, Error> {
    let dots: DotsFixture =
        serde_json::from_str(include_str!("external_usage/dots-analytics.json"))?;
    let anchor = NaiveDate::from_ymd_opt(2026, 10, 1).expect("fixture anchor");
    Ok(dots
        .data
        .into_iter()
        .filter(|day| day.client_id == "DOTS")
        .map(|day| {
            let mut row = Row::new(
                Source::OpenaiDotsNative,
                start + (day.date - anchor),
                format!("dots:{}", day.date),
            );
            row.subscription_usage_units = Some(day.daily_active_users);
            row
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;
    use serde_json::json;

    #[rstest]
    fn repeated_sync_deduplicates_rows_and_preserves_delivered_alerts() {
        let start = NaiveDate::from_ymd_opt(2026, 10, 1).unwrap();
        let end = start + Days::new(7);
        let mut snapshot = Snapshot::default();
        let data = |spend| {
            let mut rows = fixtures(start).unwrap();
            let mut real = Row::new(Source::OpenaiApi, start, "day".into());
            real.spend_usd = Some(spend);
            rows.extend([real.clone(), real]);
            rows.push(Row::new(Source::XaiApi, start, "probe".into()));
            rows
        };
        snapshot.apply(start, end, data(2.0), true);
        snapshot.ingest_grok(grok::fixture(start), true);
        snapshot.refresh_grok(end);
        assert_eq!(snapshot.alerts.len(), 2);
        assert_eq!(snapshot.alerts[0].source, Source::OpenaiApi);
        assert_eq!(snapshot.alerts[0].threshold_usd, Some(1.0));
        assert_eq!(
            snapshot.alerts[1].routine_outcome.as_deref(),
            Some("success")
        );
        let original_id = snapshot.alerts[0].id.clone();
        snapshot.alerts[0].status = Delivery::Delivered;
        snapshot.alerts[1].status = Delivery::Delivered;
        let mut stored = decode(serde_json::to_value(snapshot).unwrap()).unwrap();
        stored.apply(start, end, data(4.0), true);
        stored.ingest_grok(grok::fixture(start), true);
        stored.refresh_grok(end);
        assert_eq!(stored.alerts.len(), 2);
        assert_eq!(stored.alerts[0].id, original_id);
        assert_eq!(stored.alerts[0].status, Delivery::Delivered);
        assert_eq!(stored.alerts[1].status, Delivery::Delivered);
        assert_eq!(measured_spend(&stored.rows, Source::OpenaiApi), Some(4.0));
        assert_eq!(
            measured_spend(&stored.rows, Source::GrokBotNative),
            Some(3.5)
        );
        assert_eq!(measured_spend(&stored.rows, Source::OpenaiDotsNative), None);
        assert_eq!(measured_spend(&stored.rows, Source::XaiApi), None);
        assert!(
            stored
                .rows
                .iter()
                .all(|row| row.usage_kind == row.source.usage_kind())
        );
    }

    #[rstest]
    fn normalized_records_reject_content_fields() {
        let row = Row::new(
            Source::GrokBotNative,
            NaiveDate::from_ymd_opt(2026, 10, 1).unwrap(),
            "row".into(),
        );
        let value = serde_json::to_value(row).unwrap();
        assert!(value["spend_usd"].is_null());
        let mut record = value.clone();
        record["prompt"] = json!("sample");
        assert!(serde_json::from_value::<Row>(record).is_err());
        let mut record = value;
        record["response"] = json!("sample");
        assert!(serde_json::from_value::<Row>(record).is_err());
    }

    #[rstest]
    #[case::late_correction(false)]
    #[case::early_correction(true)]
    fn grok_otlp_keeps_only_safe_fields_and_corrects_request_view(#[case] reverse: bool) {
        let end = NaiveDate::from_ymd_opt(2026, 10, 8).unwrap();
        let mut snapshot = Snapshot::default();
        assert_eq!(measured_spend(&snapshot.rows, Source::GrokBotNative), None);
        let mut events = grok::fixture(end - Days::new(7));
        if reverse {
            events.reverse()
        }
        snapshot.ingest_grok(events, true);
        snapshot.refresh_grok(end);
        assert_eq!(
            measured_spend(&snapshot.rows, Source::GrokBotNative),
            Some(3.5)
        );
        let [request] = snapshot.grok_requests.as_slice() else {
            panic!("only the uncorrected request should remain");
        };
        assert_eq!(request.usage_event_id.as_deref(), Some("fixture-request"));
        assert_eq!(request.bot_id.as_deref(), Some("fixture-bot"));
        assert_eq!(request.turn_id.as_deref(), Some("fixture-turn"));
        assert_eq!(
            snapshot
                .rows
                .iter()
                .filter(|row| row.task_category.is_some())
                .count(),
            4
        );
        let serialized = serde_json::to_string(&snapshot).unwrap();
        assert!(!serialized.contains("private fixture message"));
        assert!(!serialized.contains("private fixture command"));
        assert!(!serialized.contains("fixture-content-event"));
    }
}
