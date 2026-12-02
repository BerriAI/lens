use lens_contract::signals::{
    NoulAnswer, Signal, SignalAttempt, SignalConfig, SignalData, SignalEvidence, SignalFlag,
    StoredTraceSignal,
};
use rstest::rstest;
use serde_json::{Value, json};

#[rstest]
fn defaults_match_the_signal_config_fixture() {
    let recorded: Value =
        serde_json::from_str(include_str!("fixtures/signals_default.json")).unwrap();
    assert_eq!(
        serde_json::to_value(SignalConfig::default()).unwrap(),
        recorded["response"]["body"]
    );
    assert_eq!(
        serde_json::from_value::<SignalConfig>(json!({})).unwrap(),
        SignalConfig::default()
    );
}

#[rstest]
#[case::choice(json!({"type":"choice","options":[" A ","B"],"alert_on":[" A "]}), json!({"type":"choice","options":["A","B"],"alert_on":["A"]}))]
#[case::score(json!({"type":"score","levels":["Little","Some","All"],"alert_on":{"max":1.25}}), json!({"type":"score","levels":["Little","Some","All"],"alert_on":{"max":1.25}}))]
#[case::explicit_yes_no(json!({"type":"yes_no"}), Value::Null)]
#[case::ten_levels(json!({"type":"score","levels":(0..10).map(|i| i.to_string()).collect::<Vec<_>>()}), json!({"type":"score","levels":(0..10).map(|i| i.to_string()).collect::<Vec<_>>(),"alert_on":{}}))]
#[case::twenty_options(json!({"type":"choice","options":(0..20).map(|i| i.to_string()).collect::<Vec<_>>()}), json!({"type":"choice","options":(0..20).map(|i| i.to_string()).collect::<Vec<_>>(),"alert_on":[]}))]
fn typed_signal_config_round_trips(#[case] input: Value, #[case] expected: Value) {
    let signal: Signal = serde_json::from_value(json!({
        "id":"custom","name":"Custom","question":"Does it match?", "answer": input
    }))
    .unwrap();
    assert_eq!(serde_json::to_value(signal).unwrap()["answer"], expected);
}

#[rstest]
#[case::choice_in(json!({"type":"choice","options":["A","B"],"alert_on":["A"]}), "A", 0.0, Some(0.8))]
#[case::choice_out(json!({"type":"choice","options":["A","B"],"alert_on":["A"]}), "B", 0.0, None)]
#[case::choice_empty(json!({"type":"choice","options":["A","B"]}), "A", 0.0, None)]
#[case::score_at_min(json!({"type":"score","levels":["A","B","C"],"alert_on":{"min":0.5,"max":1.5}}), "", 0.5, Some(0.8))]
#[case::score_at_max(json!({"type":"score","levels":["A","B","C"],"alert_on":{"min":0.5,"max":1.5}}), "", 1.5, Some(0.8))]
#[case::score_outside(json!({"type":"score","levels":["A","B","C"],"alert_on":{"max":1.5}}), "", 1.6, None)]
#[case::score_empty(json!({"type":"score","levels":["A","B","C"]}), "", 0.5, None)]
fn typed_signal_matching_uses_answer_and_inclusive_bounds(
    #[case] definition: Value,
    #[case] choice: &str,
    #[case] score: f64,
    #[case] expected: Option<f64>,
) {
    let config: SignalConfig = serde_json::from_value(json!({
        "model":"m","signals":[{"id":"custom","name":"Custom","question":"Does it match?","answer":definition}]
    })).unwrap();
    let answer = if choice.is_empty() {
        json!({"type":"score","score":score,"confidence":0.8,"probabilities":[1.0-score/2.0,0.0,score/2.0]})
    } else {
        json!({"type":"choice","choice":choice,"confidence":0.8})
    };
    let answer = serde_json::from_value(answer).unwrap();
    assert_eq!(
        config.signals[0].matching_score(&config, Some(1.0), Some(&answer)),
        expected
    );
    assert_eq!(
        config.signals[0].matching_score(&config, Some(1.0), None),
        None
    );
}

#[rstest]
#[case::too_few(json!({"type":"choice","options":["a"]}), None)]
#[case::too_many_levels(json!({"type":"score","levels":(0..11).map(|i| i.to_string()).collect::<Vec<_>>()}), None)]
#[case::too_many_options(json!({"type":"choice","options":(0..21).map(|i| i.to_string()).collect::<Vec<_>>()}), None)]
#[case::empty(json!({"type":"choice","options":["a"," "]}), None)]
#[case::long(json!({"type":"score","levels":["a","x".repeat(81)]}), None)]
#[case::duplicate(json!({"type":"score","levels":["a"," a "]}), None)]
#[case::unknown_alert_option(json!({"type":"choice","options":["a","b"],"alert_on":["c"]}), None)]
#[case::descending_range(json!({"type":"score","levels":["a","b"],"alert_on":{"min":1,"max":0}}), None)]
#[case::upper_bound(json!({"type":"score","levels":["a","b"],"alert_on":{"max":2}}), None)]
#[case::negative_bound(json!({"type":"score","levels":["a","b"],"alert_on":{"min":-1}}), None)]
#[case::with_threshold(json!({"type":"score","levels":["a","b"]}), Some(0.8))]
fn typed_signal_validation_rejects_bad_definitions(
    #[case] answer: Value,
    #[case] threshold: Option<f64>,
) {
    assert!(serde_json::from_value::<Signal>(json!({
        "id":"custom","name":"Custom","question":"Does it match?", "answer":answer, "threshold":threshold
    })).is_err());
}

#[rstest]
#[case::legacy(json!({}))]
#[case::typed(json!({"intent":{"type":"choice","choice":"A","confidence":0.7},"completion":{"type":"score","score":1.5,"confidence":0.8,"probabilities":[0.0,0.5,0.5]}}))]
fn saved_attempts_can_retain_typed_answers_alongside_binary_probabilities(#[case] answers: Value) {
    let mut data = json!({"status":"classified","model":"judge","scores":{"old":0.7}});
    if answers != json!({}) {
        data["answers"] = answers.clone();
    }
    let attempt: SignalAttempt = serde_json::from_value(data).unwrap();
    let document = serde_json::to_value(attempt).unwrap();
    let stored: SignalData = serde_json::from_value(document.clone()).unwrap();
    assert_eq!(stored.scores["old"], 0.7);
    assert_eq!(json!(stored.answers), answers);
    assert_eq!(document.get("answers").is_none(), answers == json!({}));
}

#[rstest]
#[case::implicit(json!({}), true)]
#[case::disabled(json!({"enabled": false}), false)]
fn signal_activation_defaults_on_and_round_trips_off(#[case] fields: Value, #[case] enabled: bool) {
    let mut value = json!({"id":"custom","name":"Custom","question":"Does it match?"});
    value
        .as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    let signal: Signal = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(signal.enabled, enabled);
    assert_eq!(serde_json::to_value(signal).unwrap(), value);
}

#[rstest]
#[case::empty_id("id", json!(""))]
#[case::invalid_enabled("enabled", json!("false"))]
#[case::uppercase("id", json!("A"))]
#[case::dash("id", json!("a-b"))]
#[case::digit_start("id", json!("1a"))]
#[case::unicode_id("id", json!("雪"))]
#[case::long_id("id", json!("a".repeat(65)))]
#[case::empty_name("name", json!(""))]
#[case::short_question("question", json!("ab"))]
#[case::threshold_below_min("threshold", json!(0.04))]
#[case::threshold_above_max("threshold", json!(0.96))]
#[case::model_not_string("model", json!(5))]
fn invalid_signal_fields_are_rejected(#[case] field: &str, #[case] value: Value) {
    let mut signal = json!({"id":"a","name":"Name","question":"Question?"});
    signal[field] = value;
    assert!(serde_json::from_value::<Signal>(signal).is_err());
}

#[rstest]
fn signal_overrides_round_trip_without_changing_unset_fields() {
    let config = json!({"model":"default","threshold":0.5,"signals":[
        {"id":"a","name":"A","question":"Question A?","model":"other","threshold":0.65},
        {"id":"b","name":"B","question":"Question B?"}
    ]});
    let parsed: SignalConfig = serde_json::from_value(config.clone()).unwrap();
    assert_eq!(parsed.signals[0].effective_model(&parsed), "other");
    assert_eq!(parsed.signals[0].effective_threshold(&parsed), 0.65);
    assert_eq!(parsed.signals[1].effective_model(&parsed), "default");
    assert_eq!(parsed.signals[1].effective_threshold(&parsed), 0.5);
    assert_eq!(serde_json::to_value(parsed).unwrap(), config);
}

#[rstest]
#[case::minimum("a", "雪", "雪雪雪")]
#[case::long_content(&"a".repeat(64), &"雪".repeat(61), &"雪".repeat(501))]
#[case::underscore("a_1", "Name", "Why?")]
fn signal_bounds_count_unicode_characters(
    #[case] id: &str,
    #[case] name: &str,
    #[case] question: &str,
) {
    let value = json!({"id":id,"name":name,"question":question});
    let signal: Signal = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(signal).unwrap(), value);
}

#[rstest]
#[case::lower(json!(0.05), true)]
#[case::upper(json!(0.95), true)]
#[case::numeric_string(json!("0.7"), true)]
#[case::below(json!(0.049), false)]
#[case::above(json!(0.951), false)]
#[case::nan(json!("NaN"), false)]
#[case::infinite(json!("inf"), false)]
#[case::null(json!(null), false)]
#[case::object(json!({}), false)]
fn threshold_validation_preserves_range_and_coercion(#[case] value: Value, #[case] valid: bool) {
    assert_eq!(
        serde_json::from_value::<SignalConfig>(json!({"threshold":value})).is_ok(),
        valid
    );
}

#[rstest]
#[case::empty(0, true)]
#[case::maximum(20, true)]
#[case::past_previous_limit(21, true)]
fn every_signal_is_accepted(#[case] count: usize, #[case] valid: bool) {
    let signals = (0..count)
        .map(|i| json!({"id":format!("a{i}"),"name":"A","question":"Why?"}))
        .collect::<Vec<_>>();
    assert_eq!(
        serde_json::from_value::<SignalConfig>(json!({"signals":signals})).is_ok(),
        valid
    );
}

#[rstest]
fn duplicate_signal_ids_are_rejected() {
    let signal = json!({"id":"a","name":"A","question":"Why?"});
    assert!(serde_json::from_value::<SignalConfig>(json!({"signals":[signal,signal]})).is_err());
}

#[rstest]
#[case::zero(json!(0),Some(0.0))]
#[case::one(json!(1),Some(1.0))]
#[case::coerced(json!("0.4"),Some(0.4))]
#[case::boolean(json!(true),Some(1.0))]
#[case::negative(json!(-0.1),None)]
#[case::large(json!(1.1),None)]
#[case::nan(json!("NaN"),None)]
#[case::null(json!(null),None)]
fn scores_are_validated_for_both_storage_and_decisions(
    #[case] value: Value,
    #[case] expected: Option<f64>,
) {
    let data = serde_json::from_value::<SignalData>(json!({"scores":{"a":value},"ignored":true}));
    assert_eq!(data.ok().map(|data| data.scores["a"]), expected);
    let answer =
        serde_json::from_value::<NoulAnswer>(json!({"type":"noul","noul":value,"ignored":true}));
    assert_eq!(answer.ok().map(|NoulAnswer::Noul { noul }| noul), expected);
}

#[rstest]
#[case::wrong_type(json!({"type":"score","noul":0.5}))]
#[case::missing_type(json!({"noul":0.5}))]
#[case::missing_score(json!({"type":"noul"}))]
fn decisions_require_the_noul_answer_shape(#[case] value: Value) {
    assert!(serde_json::from_value::<NoulAnswer>(value).is_err());
}

#[rstest]
#[case::utc("2026-01-02T03:04:05Z")]
#[case::offset("2026-01-02T04:04:05+01:00")]
#[case::legacy_t("2026-01-02T03:04:05")]
#[case::legacy_space("2026-01-02 03:04:05")]
fn stored_timestamps_normalize_legacy_naive_values(#[case] timestamp: &str) {
    let row:StoredTraceSignal=serde_json::from_value(json!({"trace_id":"t","config_key":"k","span_count":1,"claimed_until":timestamp,"classified_at":timestamp,"data":[]})).unwrap();
    let expected = "2026-01-02T03:04:05Z".parse().unwrap();
    assert_eq!(row.claimed_until, Some(expected));
    assert_eq!(row.classified_at, Some(expected));
    assert_eq!(row.trace_ref, "");
    assert_eq!(row.data, json!([]));
}

#[rstest]
#[case::pending(json!({"status":"pending","model":"m"}))]
#[case::missing_model(json!({"status":"classified"}))]
#[case::unknown_field(json!({"status":"classified","model":"m","extra":true}))]
fn attempts_require_completed_status_and_model(#[case] value: Value) {
    assert!(serde_json::from_value::<SignalAttempt>(value).is_err());
}

#[rstest]
fn previously_stored_signals_remain_readable_without_evidence() {
    let value = json!({"status":"classified","model":"m","scores":{"a":0.9}});
    let attempt: SignalAttempt = serde_json::from_value(value.clone()).unwrap();
    let data: SignalData = serde_json::from_value(value).unwrap();
    let flag: SignalFlag =
        serde_json::from_value(json!({"signal_id":"a","name":"A","score":0.9})).unwrap();
    assert!(attempt.evidence.is_empty());
    assert!(data.evidence.is_empty());
    assert!(flag.evidence.is_none());
    assert_eq!(
        serde_json::to_value(flag).unwrap(),
        json!({"signal_id":"a","name":"A","score":0.9})
    );
}

#[rstest]
fn signal_evidence_survives_the_storage_and_public_contract() {
    let evidence = SignalEvidence {
        span_id: "problem".into(),
        quote: "Please stop repeating this 🗿".into(),
    };
    let value =
        json!({"status":"classified","model":"m","scores":{"a":0.9},"evidence":{"a":evidence}});
    let attempt: SignalAttempt = serde_json::from_value(value).unwrap();
    let data: SignalData = serde_json::from_value(serde_json::to_value(attempt).unwrap()).unwrap();
    let flag = SignalFlag {
        signal_id: "a".into(),
        name: "A".into(),
        score: data.scores["a"],
        evidence: data.evidence.get("a").cloned(),
        answer: None,
    };
    assert_eq!(flag.evidence, Some(evidence));
    assert_eq!(
        serde_json::to_value(flag).unwrap()["evidence"]["span_id"],
        "problem"
    );
}
