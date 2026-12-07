use super::company::insert;
use super::support::{Database, database};
use lens_decisions::{Deployment, Provider, Secret};
use lens_server::models::ModelCatalog;
use litellm_lens::{company, gateway::Models};
use litellm_storage_clickhouse::{Parameter, execute_read, state::Change};
use rstest::rstest;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use wiremock::{Mock, MockServer, Request, ResponseTemplate, matchers::method};

fn env(name: &str, default: u64) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.0 >> 33
    }
    fn range(&mut self, low: u64, high: u64) -> u64 {
        low + self.next() % (high - low + 1)
    }
    fn text(&mut self, bytes: usize) -> String {
        const WORDS: [&str; 16] = ["retry", "the", "failing", "test", "deploy", "report", "customer", "table",
            "summary", "refactor", "trace", "budget", "draft", "review", "schema", "plan"];
        let mut out = String::with_capacity(bytes + 12);
        while out.len() < bytes {
            out.push_str(WORDS[(self.next() % 16) as usize]);
            out.push(' ');
        }
        out
    }
}

async fn query(database: &Database, sql: &str) -> Vec<Value> {
    let storage = &database.state.storage;
    let raw = execute_read(&storage.client, storage.config.storage().reader(), sql, &BTreeMap::<String, Parameter>::new())
        .await
        .unwrap();
    serde_json::from_str::<Value>(&raw).unwrap()["data"].as_array().unwrap().clone()
}

#[rstest]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore]
async fn work_bench(#[future(awt)] database: Database) {
    let sessions = env("BENCH_SESSIONS", 600);
    let latency = env("BENCH_LATENCY_MS", 1500);
    let rpm = env("BENCH_RPM", 0);
    let retry_after = env("BENCH_RETRY_AFTER", 0);
    let budget = Duration::from_secs(env("BENCH_BUDGET_S", 600));
    let label = std::env::var("BENCH_LABEL").unwrap_or_default();
    let categories = ["Implementation", "Debugging", "Research", "Operations", "Planning"];

    let provider = MockServer::start().await;
    let calls: Arc<Mutex<Vec<(Instant, u16)>>> = Default::default();
    let observed = calls.clone();
    Mock::given(method("POST"))
        .respond_with(move |request: &Request| {
            let now = Instant::now();
            let mut log = observed.lock().unwrap();
            let recent = log.iter().rev()
                .take_while(|(at, _)| now.duration_since(*at) < Duration::from_secs(60))
                .filter(|(_, status)| *status == 200)
                .count() as u64;
            if rpm > 0 && recent >= rpm {
                log.push((now, 429));
                let template = ResponseTemplate::new(429);
                return if retry_after > 0 {
                    template.insert_header("retry-after", retry_after.to_string().as_str())
                } else {
                    template
                };
            }
            log.push((now, 200));
            let digest = Sha256::digest(&request.body);
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(latency / 2 + u64::from(digest[1]) * latency / 255))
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
    let models = Models::new(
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
        Some(litellm_lens::gateway::GatewayConfig::new(&provider.uri(), "synthetic".into()).unwrap()),
    )
    .unwrap();
    assert!(models.refresh().await.connected);

    let mut rng = Rng(7);
    let base = chrono::Utc::now() - chrono::Duration::hours(60);
    let (mut spans, mut bytes, mut batch, mut batch_bytes) = (0u64, 0usize, Vec::new(), 0usize);
    let system = Rng(99).text(20_000);
    for n in 0..sessions {
        let count = match rng.range(0, 99) {
            0..=49 => rng.range(1, 3),
            50..=79 => rng.range(4, 30),
            80..=94 => rng.range(30, 250),
            _ => rng.range(250, 1500),
        };
        let start = base + chrono::Duration::seconds((n * 300) as i64 % 200_000);
        let trace = format!("{:032x}", n + 1);
        let mut history = vec![json!({"role":"system","content": if count > 3 { system.as_str() } else { "You are helpful" }})];
        for id in 0..count {
            let llm = id % 2 == 0;
            let at = (start + chrono::Duration::seconds(id as i64 * 20)).format("%Y-%m-%d %H:%M:%S").to_string();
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
                { let size = rng.range(100, 2000) as usize; (Value::Array(history.clone()).to_string(), rng.text(size)) }
            } else {
                { let a = rng.range(50, 800) as usize; let b = rng.range(100, 6000) as usize; (rng.text(a), rng.text(b)) }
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
                insert(&database, "otel_traces", &batch).await;
                batch.clear();
                batch_bytes = 0;
            }
        }
    }
    if !batch.is_empty() {
        insert(&database, "otel_traces", &batch).await;
    }
    println!("BENCH {label} seeded sessions={sessions} spans={spans} payload_mb={}", bytes / 1_000_000);

    let store = &database.sessions;
    store.commit(vec![Change {
        previous: store.read(company::POLICY).await.unwrap(),
        value: json!({"mode":"company","company_since_ms":0}),
    }]).await.unwrap();
    store.commit(vec![Change {
        previous: store.read("company/config").await.unwrap(),
        value: json!({"model":"judge","embedding_model":"vector","efficient_model":"writer","smart_model":"writer",
            "categories":categories,"signals":[]}),
    }]).await.unwrap();

    let service = company::CompanyWorker {
        wake: Default::default(),
        models,
        state: database.state.clone(),
        store: database.sessions.clone(),
    };
    let started = Instant::now();
    let started_at = chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let worker = tokio::spawn(service.serve());
    let mut done = 0;
    let mut tick = 0;
    while started.elapsed() < budget {
        tokio::time::sleep(Duration::from_secs(1)).await;
        done = query(&database, "SELECT uniqExact(TraceRef) AS n FROM lens_company_work SETTINGS output_format_json_quote_64bit_integers=0").await[0]["n"].as_u64().unwrap();
        tick += 1;
        if tick % 15 == 0 {
            println!("BENCH {label} t={}s classified={done}", started.elapsed().as_secs());
        }
        if done >= sessions {
            break;
        }
    }
    let wall = started.elapsed().as_secs_f64();
    worker.abort();
    let _ = worker.await;
    let log = calls.lock().unwrap().clone();
    let ok = log.iter().filter(|(_, s)| *s == 200).count();
    let limited = log.len() - ok;
    println!("BENCH {label} RESULT classified={done}/{sessions} wall_s={wall:.1} per_min={:.1} model_calls_ok={ok} model_429={limited} model_busy_s_est={:.1}",
        done as f64 * 60.0 / wall, ok as f64 * latency as f64 / 1000.0);

    println!("BENCH {label} DB {} {started_at}", database.state.storage.config.storage().database());
    let results = query(&database, "SELECT TraceRef, Category, Routine, Offline, toString(InputHints) AS hints FROM lens_company_work FINAL ORDER BY TraceRef").await;
    let digest = Sha256::digest(Value::Array(results.clone()).to_string());
    println!("BENCH {label} RESULTS rows={} sha256={digest:x}", results.len());
    if let Ok(path) = std::env::var("BENCH_OUT") {
        std::fs::write(path, Value::Array(results).to_string()).unwrap();
    }
}
