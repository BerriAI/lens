use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WorkMixEntry {
    pub label: String,
    pub pct: u8,
    pub spend_usd: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ModelMixEntry {
    pub model: String,
    pub pct: u8,
    pub spend_usd: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct WasteDriver {
    pub label: String,
    pub amount_usd: f64,
    pub traces: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SpikeSession {
    pub trace_id: String,
    pub trace_ref: String,
    pub title: String,
    pub work: String,
    pub model: String,
    pub cost_usd: f64,
    pub calls: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecommendationAction {
    Approve,
    AssignAutorouter,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntityType {
    User,
    Team,
    Organization,
    Key,
    Company,
}

impl EntityType {
    pub(super) fn scope(self, id: &str) -> String {
        match self {
            Self::User => format!("user:{id}"),
            Self::Team => format!("team:{id}"),
            Self::Organization => format!("organization:{id}"),
            Self::Key => format!("key:{id}"),
            Self::Company => "all".to_owned(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SpendInsights {
    pub entity_type: EntityType,
    pub entity_id: Option<String>,
    pub scope: String,
    pub total_spend_usd: f64,
    pub sessions: u64,
    pub ai_utilization_score: u8,
    pub avoidable_waste_usd: f64,
    pub avoidable_waste_pct: u8,
    pub cache_hit_pct: u8,
    pub avg_difficulty: Option<f64>,
    pub work_mix: Vec<WorkMixEntry>,
    pub model_mix: Vec<ModelMixEntry>,
    pub waste_drivers: Vec<WasteDriver>,
    pub spike_session: Option<SpikeSession>,
    pub recommendation: RecommendationAction,
    pub recommendation_reason: String,
}

pub(super) fn analyze(
    entity_type: EntityType,
    entity_id: Option<&str>,
    scope: &str,
    snapshot: &Value,
) -> SpendInsights {
    let totals = snapshot.get("totals").unwrap_or(&Value::Null);
    let total_spend_usd = round2(num(totals, "spend"));
    let input_tokens = uint(totals, "input");
    let cached_tokens = uint(totals, "cached");
    let sessions = uint(totals, "sessions");
    let difficulty_sum = num(totals, "difficulty");
    let rated = uint(totals, "rated");

    let avg_difficulty = (rated > 0).then(|| round1(difficulty_sum / rated as f64));
    let cache_hit_pct = if input_tokens > 0 {
        ((cached_tokens as f64 / input_tokens as f64) * 100.0)
            .clamp(0.0, 100.0)
            .round() as u8
    } else {
        0
    };

    let raw_savings = num(snapshot, "savings") + num(snapshot, "metadata_savings");
    let avoidable_waste_usd = round2(raw_savings.clamp(0.0, total_spend_usd.max(0.0)));
    let avoidable_waste_pct = if total_spend_usd > 0.0 {
        ((avoidable_waste_usd / total_spend_usd) * 100.0)
            .clamp(0.0, 100.0)
            .round() as u8
    } else {
        0
    };

    let work_mix = extract_work_mix(snapshot);
    let model_mix = extract_model_mix(snapshot);
    let waste_drivers = extract_waste_drivers(snapshot);
    let spike_session = extract_spike_session(snapshot);

    let ai_utilization_score =
        utilization_score(avoidable_waste_pct, cache_hit_pct, avg_difficulty);

    let (recommendation, recommendation_reason) = if avoidable_waste_pct >= 25 {
        (
            RecommendationAction::AssignAutorouter,
            format!(
                "{avoidable_waste_pct}% (${avoidable_waste_usd:.2}) of recent spend is avoidable. Assign Autorouter to route routine tasks to lower-cost models before raising the cap."
            ),
        )
    } else {
        (
            RecommendationAction::Approve,
            format!(
                "Low avoidable waste ({avoidable_waste_pct}%) and {cache_hit_pct}% prompt cache efficiency across {sessions} sessions. Budget increase shows strong ROI."
            ),
        )
    };

    SpendInsights {
        entity_type,
        entity_id: entity_id.map(str::to_owned),
        scope: scope.to_owned(),
        total_spend_usd,
        sessions,
        ai_utilization_score,
        avoidable_waste_usd,
        avoidable_waste_pct,
        cache_hit_pct,
        avg_difficulty,
        work_mix,
        model_mix,
        waste_drivers,
        spike_session,
        recommendation,
        recommendation_reason,
    }
}

fn utilization_score(
    avoidable_waste_pct: u8,
    cache_hit_pct: u8,
    avg_difficulty: Option<f64>,
) -> u8 {
    let mut score: f64 = 5.0;
    if avoidable_waste_pct >= 45 {
        score -= 2.5;
    } else if avoidable_waste_pct >= 25 {
        score -= 1.5;
    } else if avoidable_waste_pct >= 15 {
        score -= 0.5;
    }
    if cache_hit_pct < 50 {
        score -= 0.75;
    }
    if let Some(diff) = avg_difficulty {
        if diff < 2.2 {
            score -= 0.5;
        } else if diff >= 3.8 {
            score += 0.25;
        }
    }
    score.clamp(1.0, 5.0).round() as u8
}

fn extract_work_mix(snapshot: &Value) -> Vec<WorkMixEntry> {
    let Some(map) = snapshot
        .get("groups")
        .and_then(|g| g.get("work"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut rows: Vec<(String, f64)> = map
        .iter()
        .map(|(label, metrics)| (label.clone(), num(metrics, "spend")))
        .filter(|(_, spend)| *spend > 0.0)
        .collect();
    rows.sort_by(|a, b| b.1.total_cmp(&a.1));
    let total: f64 = rows.iter().map(|(_, spend)| *spend).sum();
    if total <= 0.0 {
        return Vec::new();
    }
    rows.into_iter()
        .take(5)
        .map(|(label, spend)| WorkMixEntry {
            label,
            pct: ((spend / total) * 100.0).round() as u8,
            spend_usd: round2(spend),
        })
        .collect()
}

fn extract_model_mix(snapshot: &Value) -> Vec<ModelMixEntry> {
    let Some(map) = snapshot
        .get("groups")
        .and_then(|g| g.get("models"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut rows: Vec<(String, f64)> = map
        .iter()
        .map(|(model, metrics)| (model.clone(), num(metrics, "spend")))
        .filter(|(_, spend)| *spend > 0.0)
        .collect();
    rows.sort_by(|a, b| b.1.total_cmp(&a.1));
    let total: f64 = rows.iter().map(|(_, spend)| *spend).sum();
    if total <= 0.0 {
        return Vec::new();
    }
    rows.into_iter()
        .take(4)
        .map(|(model, spend)| ModelMixEntry {
            model,
            pct: ((spend / total) * 100.0).round() as u8,
            spend_usd: round2(spend),
        })
        .collect()
}

fn extract_waste_drivers(snapshot: &Value) -> Vec<WasteDriver> {
    let Some(map) = snapshot.get("opportunities").and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut drivers: Vec<WasteDriver> = map
        .iter()
        .map(|(label, data)| WasteDriver {
            label: label.clone(),
            amount_usd: round2(num(data, "dollars")),
            traces: uint(data, "traces"),
        })
        .filter(|driver| driver.amount_usd > 0.0)
        .collect();
    drivers.sort_by(|a, b| b.amount_usd.total_cmp(&a.amount_usd));
    drivers.truncate(4);
    drivers
}

fn extract_spike_session(snapshot: &Value) -> Option<SpikeSession> {
    let top = snapshot
        .get("top_sessions")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())?;
    let metrics = top.get("metrics").unwrap_or(&Value::Null);
    Some(SpikeSession {
        trace_id: str_field(top, "id"),
        trace_ref: str_field(top, "ref"),
        title: str_field(top, "title"),
        work: str_field(top, "work"),
        model: str_field(top, "model"),
        cost_usd: round2(num(metrics, "spend")),
        calls: uint(metrics, "calls"),
    })
}

fn num(value: &Value, key: &str) -> f64 {
    value.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn uint(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

fn str_field(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

fn round1(value: f64) -> f64 {
    (value * 10.0).round() / 10.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;
    use serde_json::json;

    #[rstest]
    #[case::high_roi_builder(
        485.0,
        28.0,
        0.0,
        840_000,
        1_000_000,
        44.0,
        10,
        5,
        RecommendationAction::Approve
    )]
    #[case::heavy_explorer_waste(
        472.0,
        182.0,
        64.0,
        410_000,
        1_000_000,
        21.0,
        10,
        1,
        RecommendationAction::AssignAutorouter
    )]
    #[case::moderate_team_waste(
        1000.0,
        260.0,
        0.0,
        620_000,
        1_000_000,
        31.0,
        10,
        4,
        RecommendationAction::AssignAutorouter
    )]
    #[case::empty_snapshot(0.0, 0.0, 0.0, 0, 0, 0.0, 0, 4, RecommendationAction::Approve)]
    fn analyze_scores_and_recommends_from_dashboard_snapshot(
        #[case] spend: f64,
        #[case] savings: f64,
        #[case] metadata_savings: f64,
        #[case] cached: u64,
        #[case] input: u64,
        #[case] difficulty: f64,
        #[case] rated: u64,
        #[case] expected_score: u8,
        #[case] expected_action: RecommendationAction,
    ) {
        let snapshot = json!({
            "totals": {
                "spend": spend,
                "input": input,
                "cached": cached,
                "sessions": 12,
                "difficulty": difficulty,
                "rated": rated,
            },
            "savings": savings,
            "metadata_savings": metadata_savings,
            "groups": {
                "work": {
                    "Explore": { "spend": 240.0 },
                    "Code": { "spend": 130.0 },
                },
                "models": {
                    "claude-opus-4-6": { "spend": 320.0 },
                    "claude-sonnet-4-5": { "spend": 50.0 },
                },
            },
            "opportunities": {
                "Opus on routine exploration": { "dollars": 142.0, "traces": 18 },
                "Prompt cache expiry": { "dollars": 64.0, "traces": 9 },
            },
            "top_sessions": [{
                "id": "trace-504pm",
                "ref": "ref-504pm",
                "title": "Auth middleware grep loop",
                "work": "Explore",
                "model": "claude-opus-4-6",
                "metrics": { "spend": 52.4, "calls": 64 }
            }]
        });

        let insights = analyze(EntityType::User, Some("alex"), "user:alex", &snapshot);
        assert_eq!(insights.ai_utilization_score, expected_score);
        assert_eq!(insights.recommendation, expected_action);
        assert_eq!(
            insights.work_mix.first().map(|w| w.label.as_str()),
            Some("Explore")
        );
        assert_eq!(
            insights.waste_drivers.first().map(|d| d.amount_usd),
            Some(142.0)
        );
        assert_eq!(
            insights.spike_session.as_ref().map(|s| s.cost_usd),
            Some(52.4)
        );
    }
}
