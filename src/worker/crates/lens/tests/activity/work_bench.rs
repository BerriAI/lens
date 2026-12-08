use super::company::insert;
use super::support::{Database, database};
use lens_decisions::{Deployment, Provider, Secret};
use lens_server::models::ModelCatalog;
use litellm_lens::{company, gateway::Models};
use litellm_storage_clickhouse::{Parameter, execute_read, execute_statement, state::Change};
use rstest::rstest;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use wiremock::{Mock, MockServer, Request, ResponseTemplate, matchers::method};

fn env(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn range(&mut self, low: u64, high: u64) -> u64 {
        low + self.next() % (high - low + 1)
    }
    fn text(&mut self, bytes: usize) -> String {
        const WORDS: [&str; 16] = [
            "retry", "the", "failing", "test", "deploy", "report", "customer", "table", "summary",
            "refactor", "trace", "budget", "draft", "review", "schema", "plan",
        ];
        let mut out = String::with_capacity(bytes + 12);
        while out.len() < bytes {
            out.push_str(WORDS[(self.next() % 16) as usize]);
            out.push(' ');
        }
        out
    }
}

async fn try_query(database: &Database, sql: &str) -> Option<Vec<Value>> {
    let storage = &database.state.storage;
    let raw = execute_read(
        &storage.client,
        storage.config.storage().reader(),
        sql,
        &BTreeMap::<String, Parameter>::new(),
    )
    .await
    .ok()?;
    Some(
        serde_json::from_str::<Value>(&raw).ok()?["data"]
            .as_array()?
            .clone(),
    )
}

async fn query(database: &Database, sql: &str) -> Vec<Value> {
    loop {
        if let Some(rows) = try_query(database, sql).await {
            return rows;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

#[derive(Default)]
struct Provider60 {
    window: VecDeque<Instant>,
    calls: Vec<(Instant, Duration, u16)>,
    production_ok: u64,
    production_limited: Vec<Instant>,
}

impl Provider60 {
    fn used(&mut self, now: Instant) -> u64 {
        while self
            .window
            .front()
            .is_some_and(|at| now.duration_since(*at) >= Duration::from_secs(60))
        {
            self.window.pop_front();
        }
        self.window.len() as u64
    }
}

async fn seed(database: &Database, sessions: u64, light: bool) -> (u64, usize) {
    let mut rng = Rng(7);
    let base = chrono::Utc::now() - chrono::Duration::hours(60);
    let (mut spans, mut bytes, mut batch, mut batch_bytes) = (0u64, 0usize, Vec::new(), 0usize);
    let system = Rng(99).text(20_000);
    for n in 0..sessions {
        let count = match rng.range(0, 99) {
            _ if light => 2,
            0..=49 => rng.range(1, 3),
            50..=79 => rng.range(4, 30),
            80..=94 => rng.range(30, 250),
            _ => rng.range(250, 1500),
        };
        let start = base + chrono::Duration::seconds((n * 300) as i64 % 200_000);
        let trace = format!("{:032x}", n + 1);
        let mut history = vec![
            json!({"role":"system","content": if count > 3 { system.as_str() } else { "You are helpful" }}),
        ];
        for id in 0..count {
            let llm = id % 2 == 0;
            let at = (start + chrono::Duration::seconds(id as i64 * 20))
                .format("%Y-%m-%d %H:%M:%S")
                .to_string();
            let (input, output) = if llm {
                let size = rng.range(200, 1500) as usize;
                history.push(json!({"role":"user","content":rng.text(size)}));
                if rng.range(0, 9) == 0 {
                    let size = rng.range(4000, 30_000) as usize;
                    history.push(json!({"role":"tool","content":rng.text(size)}));
                }
                if history.len() > 40 {
                    history.drain(1..history.len() - 39);
                }
                let size = rng.range(100, 2000) as usize;
                (Value::Array(history.clone()).to_string(), rng.text(size))
            } else {
                let a = rng.range(50, 800) as usize;
                let b = rng.range(100, 6000) as usize;
                (rng.text(a), rng.text(b))
            };
            bytes += input.len() + output.len();
            batch_bytes += input.len() + output.len();
            batch.push(json!({
                "Timestamp": at, "TraceId": trace, "SpanId": format!("{id:016x}"),
                "ParentSpanId": if id == 0 { String::new() } else { format!("{:016x}", 0) },
                "SpanName": if llm { "chat" } else { "tool" }, "ServiceName": "fixture",
                "TeamId": format!("team-{}", n % 7), "ApiKeyHash": format!("key-{}", n % 23),
                "UserId": format!("user-{}", n % 40), "Duration": 1_000_000_000_u64, "EngineReceivedMs": 1,
                "ObservationType": if llm { "llm" } else { "tool" },
                "LiteLLMRequestId": if llm { format!("req-{n}-{id}") } else { String::new() },
                "Model": "model-a", "Input": input, "Output": output,
            }));
            spans += 1;
            if batch_bytes > 40_000_000 {
                insert(database, "otel_traces", &batch).await;
                batch.clear();
                batch_bytes = 0;
            }
        }
    }
    if !batch.is_empty() {
        insert(database, "otel_traces", &batch).await;
    }
    (spans, bytes)
}

#[rstest]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn work_bench(#[future(awt)] database: Database) {
    let sessions = env("BENCH_SESSIONS", 600);
    let latency = env("BENCH_LATENCY_MS", 1500);
    let rpm = env("BENCH_RPM", 0);
    let retry_after = env("BENCH_RETRY_AFTER", 0);
    let headers = env("BENCH_QUOTA_HEADERS", 0) == 1;
    let production = env("BENCH_PROD_RPM", 0);
    let step_rpm = env("BENCH_PROD_STEP_RPM", production);
    let step_at = Duration::from_secs(env("BENCH_PROD_STEP_AT_S", 0));
    let outage = (
        Duration::from_secs(env("BENCH_OUTAGE_FROM_S", 0)),
        Duration::from_secs(env("BENCH_OUTAGE_TO_S", 0)),
    );
    let budget = Duration::from_secs(env("BENCH_BUDGET_S", 600));
    let label = std::env::var("BENCH_LABEL").unwrap_or_default();
    let categories = [
        "Implementation",
        "Debugging",
        "Research",
        "Operations",
        "Planning",
    ];

    let storage = &database.state.storage;
    let name = storage.config.storage().database().to_owned();
    let existing = query(
        &database,
        "SELECT count() AS n FROM otel_traces SETTINGS output_format_json_quote_64bit_integers=0",
    )
    .await[0]["n"]
        .as_u64()
        .unwrap();
    if existing == 0 {
        let (spans, bytes) = seed(&database, sessions, env("BENCH_LIGHT", 0) == 1).await;
        println!(
            "BENCH {label} seeded sessions={sessions} spans={spans} payload_mb={}",
            bytes / 1_000_000
        );
    } else {
        println!("BENCH {label} reusing database={name} spans={existing}");
    }
    if env("BENCH_SEED_ONLY", 0) == 1 {
        return;
    }
    execute_statement(
        &storage.client,
        storage.config.storage().writer(),
        &format!("TRUNCATE TABLE `{name}`.lens_company_work"),
        Duration::from_secs(30),
    )
    .await
    .unwrap();

    let provider = MockServer::start().await;
    let shared: Arc<Mutex<Provider60>> = Default::default();
    let observed = shared.clone();
    let epoch = Instant::now();
    Mock::given(method("POST"))
        .respond_with(move |request: &Request| {
            let now = Instant::now();
            let mut state = observed.lock().unwrap();
            let elapsed = now.duration_since(epoch);
            if outage.1 > outage.0 && elapsed >= outage.0 && elapsed < outage.1 {
                state.calls.push((now, Duration::ZERO, 503));
                return ResponseTemplate::new(503);
            }
            let used = state.used(now);
            let quota = |template: ResponseTemplate, used: u64| {
                if headers && rpm > 0 {
                    template
                        .insert_header("x-ratelimit-limit-requests", rpm.to_string().as_str())
                        .insert_header(
                            "x-ratelimit-remaining-requests",
                            rpm.saturating_sub(used).to_string().as_str(),
                        )
                } else {
                    template
                }
            };
            if rpm > 0 && used >= rpm {
                state.calls.push((now, Duration::ZERO, 429));
                let template = quota(ResponseTemplate::new(429), used);
                return if retry_after > 0 {
                    template.insert_header("retry-after", retry_after.to_string().as_str())
                } else {
                    template
                };
            }
            state.window.push_back(now);
            let digest = Sha256::digest(&request.body);
            let delay = Duration::from_millis(latency / 2 + u64::from(digest[1]) * latency / 255);
            state.calls.push((now, delay, 200));
            quota(ResponseTemplate::new(200), used + 1)
                .set_delay(delay)
                .set_body_json(json!({"answers":{
                    "work":{"type":"choice","choice":categories[usize::from(digest[0]) % 5],"confidence":1.0},
                    "routine":{"type":"noul","noul":f64::from(digest[2]) / 255.0},
                    "offline":{"type":"noul","noul":f64::from(digest[3]) / 255.0}
                }}))
        })
        .mount(&provider)
        .await;
    Mock::given(method("GET"))
        .and(wiremock::matchers::path("/model_group/info"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"data":[
            {"model_group":"vector","mode":"embedding"},
            {"model_group":"writer","mode":"chat","input_cost_per_token":0.0,"output_cost_per_token":0.0,"max_output_tokens":8192}
        ]})))
        .mount(&provider)
        .await;
    let real = std::env::var("BENCH_REAL_MODEL").ok();
    let models = match &real {
        Some(_) => Models::new(
            vec![],
            vec![],
            None,
            Some(
                litellm_lens::gateway::GatewayConfig::new(
                    &std::env::var("LITELLM_PROXY_API_BASE").unwrap(),
                    std::env::var("LITELLM_PROXY_API_KEY").unwrap(),
                )
                .unwrap(),
            ),
        )
        .unwrap(),
        None => Models::new(
            vec![],
            vec![Deployment {
                name: "judge".into(),
                model: "typesafe/jev-latest".into(),
                provider: Provider::Typesafe,
                max_input_tokens: None,
                api_base: Some(provider.uri().parse().unwrap()),
                api_key: Some(Secret::new("synthetic")),
            }],
            None,
            Some(
                litellm_lens::gateway::GatewayConfig::new(&provider.uri(), "synthetic".into())
                    .unwrap(),
            ),
        )
        .unwrap(),
    };
    assert!(models.refresh().await.connected);

    let store = &database.sessions;
    let pause = format!(
        "company/model-pause/{:x}",
        Sha256::digest(real.as_deref().unwrap_or("judge").as_bytes())
    );
    for (key, value) in [
        (
            company::POLICY,
            json!({"mode":"company","company_since_ms":0}),
        ),
        (
            "company/config",
            match &real {
                Some(model) => {
                    json!({"model":model,"embedding_model":std::env::var("BENCH_REAL_EMBEDDING").unwrap(),
                    "efficient_model":model,"smart_model":model,"categories":categories,"signals":[]})
                }
                None => {
                    json!({"model":"judge","embedding_model":"vector","efficient_model":"writer","smart_model":"writer",
                    "categories":categories,"signals":[]})
                }
            },
        ),
        ("company/worker", Value::Null),
        ("company/recent-sample", Value::Null),
        (pause.as_str(), Value::Null),
    ] {
        let previous = store.read(key).await.unwrap();
        if previous.value != value {
            store
                .commit(vec![Change { previous, value }])
                .await
                .unwrap();
        }
    }

    let service = company::CompanyWorker {
        wake: Default::default(),
        models,
        state: database.state.clone(),
        store: database.sessions.clone(),
    };
    let started = Instant::now();
    let started_at = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let traffic = shared.clone();
    let caller = tokio::spawn(async move {
        let mut owed = 0.0;
        loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            let now = Instant::now();
            let rate = if step_at > Duration::ZERO && now.duration_since(started) >= step_at {
                step_rpm
            } else {
                production
            };
            owed += rate as f64 / 1200.0;
            let mut state = traffic.lock().unwrap();
            while owed >= 1.0 {
                owed -= 1.0;
                if rpm > 0 && state.used(now) >= rpm {
                    state.production_limited.push(now);
                } else {
                    state.window.push_back(now);
                    state.production_ok += 1;
                }
            }
        }
    });
    let worker = tokio::spawn(service.serve());
    let mut done = 0;
    let mut tick = 0;
    let mut rejected_polls = 0;
    while started.elapsed() < budget {
        tokio::time::sleep(Duration::from_secs(1)).await;
        match try_query(&database, "SELECT uniqExact(TraceRef) AS n FROM lens_company_work SETTINGS output_format_json_quote_64bit_integers=0").await {
            Some(rows) => done = rows[0]["n"].as_u64().unwrap(),
            None => rejected_polls += 1,
        }
        tick += 1;
        if tick % 15 == 0 {
            println!(
                "BENCH {label} t={}s classified={done}",
                started.elapsed().as_secs()
            );
        }
        if done >= sessions {
            break;
        }
    }
    let wall = started.elapsed().as_secs_f64();
    worker.abort();
    caller.abort();
    let _ = worker.await;
    let state = std::mem::take(&mut *shared.lock().unwrap());
    let ok: Vec<_> = state.calls.iter().filter(|call| call.2 == 200).collect();
    let limited = state.calls.iter().filter(|call| call.2 == 429).count();
    let failed = state.calls.len() - ok.len() - limited;
    let peak_minute = ok
        .iter()
        .map(|call| {
            ok.iter()
                .filter(|other| {
                    other.0 >= call.0 && other.0.duration_since(call.0) < Duration::from_secs(60)
                })
                .count()
        })
        .max()
        .unwrap_or(0);
    let peak_parallel = ok
        .iter()
        .map(|call| {
            ok.iter()
                .filter(|other| other.0 <= call.0 && other.0 + other.1 > call.0)
                .count()
        })
        .max()
        .unwrap_or(0);
    println!(
        "BENCH {label} RESULT classified={done}/{sessions} wall_s={wall:.1} per_s={:.2} per_min={:.1} model_ok={} model_429={limited} model_5xx={failed} peak_rpm={peak_minute} peak_parallel={peak_parallel} production_ok={} production_429={} rejected_polls={rejected_polls}",
        done as f64 / wall,
        done as f64 * 60.0 / wall,
        ok.len(),
        state.production_ok,
        state.production_limited.len(),
    );
    let minute = |at: &Instant| at.duration_since(started).as_secs() / 60;
    for n in 0..=(wall as u64 / 60) {
        println!(
            "BENCH {label} MINUTE {n} model_ok={} model_429={} production_429={}",
            state
                .calls
                .iter()
                .filter(|call| call.2 == 200 && minute(&call.0) == n)
                .count(),
            state
                .calls
                .iter()
                .filter(|call| call.2 == 429 && minute(&call.0) == n)
                .count(),
            state
                .production_limited
                .iter()
                .filter(|at| minute(at) == n)
                .count(),
        );
    }
    println!("BENCH {label} DB {name} {started_at}");
    let spread = query(&database, "SELECT Category AS category, count() AS n FROM lens_company_work FINAL GROUP BY category ORDER BY n DESC SETTINGS output_format_json_quote_64bit_integers=0").await;
    println!("BENCH {label} CATEGORIES {}", Value::Array(spread));
    let results = query(&database, "SELECT TraceRef, Category, Routine, Offline, toString(InputHints) AS hints FROM lens_company_work FINAL ORDER BY TraceRef").await;
    let digest = Sha256::digest(Value::Array(results.clone()).to_string());
    println!(
        "BENCH {label} RESULTS rows={} sha256={digest:x}",
        results.len()
    );
    if let Ok(path) = std::env::var("BENCH_OUT") {
        std::fs::write(path, Value::Array(results).to_string()).unwrap();
    }
}
