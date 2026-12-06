use std::{collections::BTreeMap, sync::Arc, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, Method, StatusCode},
    routing::get,
};
use chrono::{DateTime, Days, NaiveDate, Utc};
use lens_auth::Authentication;
use lens_contract::auth::Role;
use litellm_storage_clickhouse::{
    sessions::Sessions,
    state::{Change, ClickHouseState},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};

const SNAPSHOT: &str = "external-usage/prototype-v1";
const GROK_THRESHOLD: f64 = 1.0;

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
    threshold_usd: f64,
    spend_usd: f64,
    provenance: Provenance,
    status: Delivery,
}

#[derive(Default, Deserialize, Serialize)]
struct Snapshot {
    period_start: Option<NaiveDate>,
    period_end: Option<NaiveDate>,
    rows: Vec<Row>,
    alerts: Vec<Alert>,
    openai_status: Option<String>,
    xai_status: Option<String>,
}

impl Snapshot {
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
        for source in [Source::OpenaiApi, Source::GrokBotNative] {
            let Some(spend) = measured_spend(&self.rows, source).filter(|spend| spend.is_finite())
            else {
                continue;
            };
            let previous = self.alerts.iter().find(|event| {
                event.source == source && event.period_start == start && event.period_end == end
            });
            let threshold = match source {
                Source::OpenaiApi => previous.map_or(spend / 2.0, |event| event.threshold_usd),
                _ => GROK_THRESHOLD,
            };
            if threshold > 0.0 && spend >= threshold {
                let id = format!("{source:?}:{start}:{end}:{threshold}");
                if !self.alerts.iter().any(|event| event.id == id) {
                    self.alerts.push(Alert {
                        id,
                        source,
                        period_start: start,
                        period_end: end,
                        threshold_usd: threshold,
                        spend_usd: spend,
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
            .with_state(Arc::new(Prototype {
                store: auth.sessions.0.clone(),
                auth,
                client,
                receiver,
            })),
    ))
}

#[derive(Debug, thiserror::Error)]
enum Error {
    #[error("External usage sync does not accept a request body")]
    Body,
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
            Self::Body => StatusCode::BAD_REQUEST,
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
    Ok(serde_json::from_value(value)?)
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
    Ok(Json(decode(app.store.read(SNAPSHOT).await?.value)?))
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
    let previous = app.store.read(SNAPSHOT).await?;
    let mut snapshot = decode(previous.value.clone())?;
    snapshot.apply(start, end, rows, app.receiver.is_some());
    snapshot.openai_status = Some(openai_status.to_owned());
    snapshot.xai_status = Some(xai_status.to_owned());
    app.store
        .commit(vec![Change {
            previous,
            value: serde_json::to_value(&snapshot)?,
        }])
        .await?;
    match app.receiver.as_deref() {
        Some(receiver) => Ok(Json(app.deliver(receiver).await?)),
        None => Ok(Json(snapshot)),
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
struct BillingFixture {
    data: Vec<BillingItem>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BillingItem {
    billing_item_id: String,
    product: String,
    event_time: DateTime<Utc>,
    usage_type: String,
    principal: Principal,
    usage: BTreeMap<String, String>,
    pricing: Pricing,
}

#[derive(Deserialize)]
struct Principal {
    #[serde(rename = "type")]
    kind: String,
    id: String,
}

#[derive(Deserialize)]
struct Pricing {
    currency: String,
    contracted: String,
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ToolActivity {
    request_id: String,
    day_offset: u64,
    team: String,
    tool_name: String,
}

fn fixtures(start: NaiveDate) -> Result<Vec<Row>, Error> {
    let billing: BillingFixture =
        serde_json::from_str(include_str!("external_usage/grok-billing.json"))?;
    let dots: DotsFixture =
        serde_json::from_str(include_str!("external_usage/dots-analytics.json"))?;
    let tools: Vec<ToolActivity> =
        serde_json::from_str(include_str!("external_usage/grok-tools.json"))?;
    let anchor = NaiveDate::from_ymd_opt(2026, 10, 1).expect("fixture anchor");
    let shift = |date: NaiveDate| start + (date - anchor);
    let bills = billing
        .data
        .into_iter()
        .filter(|item| item.product == "grok-bot")
        .map(|item| {
            let mut row = Row::new(
                Source::GrokBotNative,
                shift(item.event_time.date_naive()),
                item.billing_item_id,
            );
            match item.principal.kind.as_str() {
                "team" => row.team = Some(item.principal.id),
                "user" => row.member = Some(item.principal.id),
                _ => {}
            }
            if item.usage_type == "on_demand" && item.pricing.currency == "USD" {
                row.spend_usd = item.pricing.contracted.parse().ok();
            }
            if item.usage_type == "included" {
                row.subscription_usage_units = item
                    .usage
                    .get("requests")
                    .and_then(|count| count.parse().ok());
            }
            row
        });
    let dots = dots
        .data
        .into_iter()
        .filter(|day| day.client_id == "DOTS")
        .map(|day| {
            let mut row = Row::new(
                Source::OpenaiDotsNative,
                shift(day.date),
                format!("dots:{}", day.date),
            );
            row.subscription_usage_units = Some(day.daily_active_users);
            row
        });
    let tools = tools.into_iter().map(|tool| {
        let mut row = Row::new(
            Source::GrokBotNative,
            start + Days::new(tool.day_offset),
            tool.request_id,
        );
        row.team = Some(tool.team);
        row.task_category = Some(tool.tool_name);
        row
    });
    Ok(bills.chain(dots).chain(tools).collect())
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
        assert_eq!(snapshot.alerts.len(), 2);
        assert_eq!(snapshot.alerts[0].source, Source::OpenaiApi);
        assert_eq!(snapshot.alerts[0].threshold_usd, 1.0);
        let original_id = snapshot.alerts[0].id.clone();
        snapshot.alerts[0].status = Delivery::Delivered;
        let mut stored = decode(serde_json::to_value(snapshot).unwrap()).unwrap();
        stored.apply(start, end, data(4.0), true);
        assert_eq!(stored.alerts.len(), 2);
        assert_eq!(stored.alerts[0].id, original_id);
        assert_eq!(stored.alerts[0].status, Delivery::Delivered);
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
    fn normalized_records_and_tool_fixtures_reject_content_fields() {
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
        assert!(
            serde_json::from_value::<ToolActivity>(json!({
                "request_id": "fixture", "day_offset": 0, "team": "Support",
                "tool_name": "search", "messages": [],
            }))
            .is_err()
        );
    }
}
