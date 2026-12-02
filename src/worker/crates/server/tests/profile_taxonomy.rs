use chrono::{DateTime, Duration, Utc};
use lens_contract::profiles::{
    ActivationRequest, CategoryUpdate, ClassificationWindow, DiscoveryModelChoice,
    DiscoveryModelOptions, DiscoveryPoint, DiscoveryRequest, DiscoveryRun, ProfileSettings,
    ProfileSettingsUpdate, ProfileStartRequest, ResetRequest, TaskDefinition, TaskEdit, Taxonomy,
    TaxonomyRevisionRequest, TaxonomyStatus, TaxonomyTarget, WorkType, WorkTypesRequest,
};
use lens_server::profiles::taxonomy::{
    AgentState, Changes, LEASE, ModelRole, TransitionError, activate, claim, complete, edit_task,
    reset, resume, start_continuous, start_discovery, start_work_types, update_categories,
    update_settings,
};
use rstest::{fixture, rstest};

fn now() -> DateTime<Utc> {
    DateTime::from_timestamp(1_800_000_000, 0).expect("time")
}

fn later(minutes: i64) -> DateTime<Utc> {
    now() + Duration::minutes(minutes)
}

fn choice() -> DiscoveryModelChoice {
    DiscoveryModelChoice {
        discovery: "claude-haiku".into(),
        embedding: "qwen-embed".into(),
        classification: "typesafe/jev-latest".into(),
    }
}

fn options() -> DiscoveryModelOptions {
    DiscoveryModelOptions {
        discovery: vec!["claude-haiku".into(), "claude-sonnet".into()],
        embedding: vec!["qwen-embed".into()],
        classification: vec!["typesafe/jev-latest".into()],
    }
}

fn settings(enabled: bool) -> ProfileSettings {
    ProfileSettings {
        automation: None,
        agent: "agent".into(),
        enabled,
        models: choice(),
        revision: 4,
        updated_at: None,
    }
}

const ELIGIBLE: u64 = 42;

fn request(max_runs: u32) -> DiscoveryRequest {
    DiscoveryRequest {
        agent: "agent".into(),
        start_ms: 1_000,
        end_ms: 9_000,
        max_runs,
        revision: 0,
    }
}

fn task(task_id: &str) -> TaskDefinition {
    TaskDefinition {
        task_id: task_id.into(),
        name: "Debug failing tests".into(),
        description: String::new(),
        inclusion_criteria: String::new(),
        exclusion_criteria: String::new(),
        required_capabilities: Vec::new(),
        example_trace_ids: vec!["trace".into()],
    }
}

fn applied(state: &AgentState, changes: Changes) -> AgentState {
    AgentState {
        working: changes.working.or_else(|| state.working.clone()),
        active: changes.active.or_else(|| state.active.clone()),
        settings: changes.settings.or_else(|| state.settings.clone()),
    }
}

fn shown(state: &AgentState) -> DiscoveryRequest {
    DiscoveryRequest {
        revision: state.under_review().map_or(0, |working| working.revision),
        ..request(100)
    }
}

fn start(state: &AgentState, job_id: &str) -> Result<AgentState, TransitionError> {
    start_discovery(state, "tax", &shown(state), ELIGIBLE, job_id.into(), now())
        .map(|changes| applied(state, changes))
}

fn finish(state: &AgentState, job_id: &str) -> AgentState {
    let working = state.working.clone().expect("working");
    let claimed = claim(&working, now()).expect("claim");
    let attempt = claimed.job.as_ref().map_or(0, |job| job.attempts);
    let done = complete(
        Some(claimed),
        job_id,
        attempt,
        Ok((vec![task("a")], Vec::new())),
        now(),
    )
    .expect("draft");
    AgentState {
        working: Some(done),
        ..state.clone()
    }
}

fn activation(state: &AgentState, backfill: bool) -> ActivationRequest {
    ActivationRequest {
        agent: "agent".into(),
        revision: state.working.as_ref().map_or(0, |working| working.revision),
        backfill,
    }
}

fn activated(state: &AgentState, backfill: bool) -> AgentState {
    applied(
        state,
        activate(state, &activation(state, backfill), now()).expect("activate"),
    )
}

fn update(
    state: &AgentState,
    enabled: bool,
    models: DiscoveryModelChoice,
) -> ProfileSettingsUpdate {
    ProfileSettingsUpdate {
        agent: "agent".into(),
        revision: state
            .settings
            .as_ref()
            .map_or(0, |settings| settings.revision),
        enabled,
        models,
    }
}

fn revision_of(taxonomy: Option<&Taxonomy>) -> TaxonomyRevisionRequest {
    TaxonomyRevisionRequest {
        agent: "agent".into(),
        revision: taxonomy.map_or(0, |taxonomy| taxonomy.revision),
    }
}

fn rename(state: &AgentState, name: &str) -> TaskEdit {
    TaskEdit {
        agent: "agent".into(),
        revision: state.working.as_ref().map_or(0, |working| working.revision),
        name: name.into(),
        description: String::new(),
        inclusion_criteria: String::new(),
        exclusion_criteria: String::new(),
        required_capabilities: Vec::new(),
    }
}

#[fixture]
fn enabled() -> AgentState {
    AgentState {
        settings: Some(settings(true)),
        ..AgentState::default()
    }
}

#[fixture]
fn drafted(enabled: AgentState) -> AgentState {
    finish(&start(&enabled, "job").expect("start"), "job")
}

#[fixture]
fn active(drafted: AgentState) -> AgentState {
    activated(&drafted, false)
}

#[rstest]
#[case::never_configured(AgentState::default())]
#[case::turned_off(AgentState { settings: Some(settings(false)), ..AgentState::default() })]
fn discovery_is_refused_until_the_agent_opts_in(#[case] state: AgentState) {
    assert_eq!(start(&state, "job"), Err(TransitionError::Disabled));
}

#[rstest]
fn both_language_stages_use_the_one_discovery_model_chosen_at_request_time(enabled: AgentState) {
    let started = start(&enabled, "job").expect("start");
    let models = started.working.expect("working").models;

    assert_eq!(models.distill, "claude-haiku");
    assert_eq!(models.synthesis, models.distill);
    assert_eq!(models.embedding, "qwen-embed");
    assert_eq!(models.decision, "typesafe/jev-latest");
}

#[rstest]
fn a_second_discovery_is_refused_while_one_is_running(enabled: AgentState) {
    let started = start(&enabled, "job").expect("start");

    assert_eq!(start(&started, "job-2"), Err(TransitionError::Running));
}

#[rstest]
#[case::too_small(19)]
#[case::too_large(501)]
fn discovery_size_is_bounded(enabled: AgentState, #[case] max_runs: u32) {
    let result = start_discovery(
        &enabled,
        "tax",
        &request(max_runs),
        ELIGIBLE,
        "job".into(),
        now(),
    );

    assert_eq!(result, Err(TransitionError::InvalidSize));
}

#[rstest]
#[case::one_short(19, Err(TransitionError::TooFewRuns))]
#[case::exactly_enough(20, Ok(TaxonomyStatus::Discovering))]
fn discovery_needs_twenty_eligible_runs_even_when_the_size_allows_it(
    enabled: AgentState,
    #[case] eligible: u64,
    #[case] expected: Result<TaxonomyStatus, TransitionError>,
) {
    let result = start_discovery(
        &enabled,
        "tax",
        &request(300),
        eligible,
        "job".into(),
        now(),
    );

    assert_eq!(
        result.map(|changes| changes.working.map(|working| working.status)),
        expected.map(Some)
    );
}

#[rstest]
fn activation_classifies_only_runs_that_start_from_then_on(drafted: AgentState) {
    let state = activated(&drafted, false);
    let active = state.active().expect("active");

    assert_eq!(active.status, TaxonomyStatus::Frozen);
    assert_eq!(
        active.windows,
        vec![ClassificationWindow {
            start_ms: now().timestamp_millis(),
            end_ms: None
        }]
    );
    assert_eq!(state.under_review(), None);
}

#[rstest]
fn backfill_adds_only_the_draft_discovery_range(drafted: AgentState) {
    let state = activated(&drafted, true);

    assert_eq!(
        state.active().expect("active").windows,
        vec![
            ClassificationWindow {
                start_ms: 1_000,
                end_ms: Some(9_000)
            },
            ClassificationWindow {
                start_ms: now().timestamp_millis(),
                end_ms: None
            },
        ]
    );
}

#[rstest]
fn a_live_draft_cannot_be_activated_after_discovery_is_turned_off(drafted: AgentState) {
    let off = AgentState {
        settings: Some(settings(false)),
        ..drafted.clone()
    };

    assert_eq!(
        activate(&off, &activation(&off, false), now()),
        Err(TransitionError::Disabled)
    );
}

#[rstest]
fn a_new_discovery_replaces_only_the_draft_the_caller_last_saw(drafted: AgentState) {
    let unseen = start_discovery(
        &drafted,
        "tax",
        &request(100),
        ELIGIBLE,
        "job-2".into(),
        now(),
    );
    let seen = start_discovery(
        &drafted,
        "tax",
        &shown(&drafted),
        ELIGIBLE,
        "job-2".into(),
        now(),
    );

    assert_eq!(unseen, Err(TransitionError::Stale));
    assert_eq!(
        seen.map(|changes| changes.working.map(|working| working.status)),
        Ok(Some(TaxonomyStatus::Discovering))
    );
}

#[rstest]
fn the_active_taxonomy_keeps_rendering_while_a_new_draft_is_discovered(active: AgentState) {
    let before = active.active().cloned();

    let rediscovering = start(&active, "job-2").expect("rediscover");

    assert_eq!(rediscovering.active().cloned(), before);
    assert_eq!(
        rediscovering.under_review().map(|working| working.status),
        Some(TaxonomyStatus::Discovering)
    );
    assert!(
        rediscovering.under_review().map(|working| working.version)
            > before.map(|taxonomy| taxonomy.version)
    );
}

#[rstest]
fn pausing_closes_classification_and_preserves_the_discovery_job(active: AgentState) {
    let rediscovering = start(&active, "job-2").expect("rediscover");
    let off = applied(
        &rediscovering,
        update_settings(
            &rediscovering,
            &update(&rediscovering, false, choice()),
            &DiscoveryModelOptions::default(),
            later(5),
        )
        .expect("disable"),
    );
    let working = off.working.clone().expect("working");
    let claimed_before = rediscovering
        .working
        .clone()
        .and_then(|working| claim(&working, now()));

    assert!(!off.enabled());
    assert_eq!(
        off.active().expect("active").windows,
        vec![ClassificationWindow {
            start_ms: now().timestamp_millis(),
            end_ms: Some(later(5).timestamp_millis())
        }]
    );
    assert_eq!(working.status, TaxonomyStatus::Discovering);
    assert_eq!(
        working.tasks,
        rediscovering.working.as_ref().expect("working").tasks
    );
    assert_eq!(
        working.points,
        rediscovering.working.as_ref().expect("working").points
    );
    let paused_job = working.job.as_ref().expect("paused job");
    let original_job = rediscovering
        .working
        .as_ref()
        .expect("working")
        .job
        .as_ref()
        .expect("job");
    assert_eq!(
        (paused_job.start_ms, paused_job.end_ms, paused_job.max_runs),
        (
            original_job.start_ms,
            original_job.end_ms,
            original_job.max_runs
        )
    );
    assert!(paused_job.lease_until.is_none());
    assert!(working.error.is_none());
    assert_eq!(
        complete(
            Some(working),
            "job-2",
            claimed_before
                .and_then(|claimed| claimed.job)
                .map_or(1, |job| job.attempts),
            Ok((vec![task("late")], Vec::new())),
            later(6)
        ),
        Err(TransitionError::Stale)
    );
}

#[rstest]
fn turning_discovery_back_on_leaves_classification_paused_until_resumed(active: AgentState) {
    let off = applied(
        &active,
        update_settings(
            &active,
            &update(&active, false, choice()),
            &DiscoveryModelOptions::default(),
            later(5),
        )
        .expect("disable"),
    );
    let on = applied(
        &off,
        update_settings(&off, &update(&off, true, choice()), &options(), later(30))
            .expect("enable"),
    );

    let resumed = applied(
        &on,
        resume(&on, &revision_of(on.active()), later(40)).expect("resume"),
    );

    assert_eq!(on.active(), off.active());
    assert_eq!(
        resumed.active().expect("active").windows,
        vec![
            ClassificationWindow {
                start_ms: now().timestamp_millis(),
                end_ms: Some(later(5).timestamp_millis())
            },
            ClassificationWindow {
                start_ms: later(40).timestamp_millis(),
                end_ms: None
            },
        ]
    );
}

#[rstest]
fn resuming_needs_discovery_on_and_classification_stopped(active: AgentState) {
    let off = AgentState {
        settings: Some(settings(false)),
        ..active.clone()
    };

    assert_eq!(
        resume(&off, &revision_of(off.active()), later(1)),
        Err(TransitionError::Disabled)
    );
    assert_eq!(
        resume(&active, &revision_of(active.active()), later(1)),
        Err(TransitionError::AlreadyClassifying)
    );
}

#[rstest]
#[case::missing_alias(DiscoveryModelChoice { embedding: String::new(), ..choice() }, TransitionError::Unconfigured)]
#[case::unknown_chat_model(DiscoveryModelChoice { discovery: "gone".into(), ..choice() }, TransitionError::UnavailableModel(ModelRole::Discovery))]
#[case::unknown_embedding(DiscoveryModelChoice { embedding: "claude-haiku".into(), ..choice() }, TransitionError::UnavailableModel(ModelRole::Embedding))]
#[case::chat_model_as_classifier(DiscoveryModelChoice { classification: "claude-sonnet".into(), ..choice() }, TransitionError::UnavailableModel(ModelRole::Classification))]
fn opting_in_requires_an_available_model_for_each_role(
    #[case] models: DiscoveryModelChoice,
    #[case] expected: TransitionError,
) {
    let state = AgentState::default();

    assert_eq!(
        update_settings(&state, &update(&state, true, models), &options(), now()),
        Err(expected)
    );
}

#[rstest]
fn turning_discovery_off_works_without_a_model_catalog(enabled: AgentState) {
    let gone = DiscoveryModelChoice {
        discovery: "removed-model".into(),
        ..choice()
    };

    let off = update_settings(
        &enabled,
        &update(&enabled, false, gone),
        &DiscoveryModelOptions::default(),
        now(),
    )
    .expect("disable");

    assert_eq!(
        off.settings
            .map(|settings| (settings.enabled, settings.revision)),
        Some((false, 5))
    );
}

#[rstest]
fn saving_settings_trims_aliases_and_rejects_a_stale_form(enabled: AgentState) {
    let padded = DiscoveryModelChoice {
        discovery: " claude-haiku ".into(),
        ..choice()
    };
    let saved = applied(
        &enabled,
        update_settings(&enabled, &update(&enabled, true, padded), &options(), now())
            .expect("save"),
    );

    let stale = update_settings(&saved, &update(&enabled, true, choice()), &options(), now());

    assert_eq!(
        saved.settings.map(|settings| settings.models),
        Some(choice())
    );
    assert_eq!(stale, Err(TransitionError::Stale));
}

#[rstest]
fn removing_the_active_taxonomy_never_reuses_its_generation(active: AgentState) {
    let request = ResetRequest {
        agent: "agent".into(),
        revision: active.active().map_or(0, |taxonomy| taxonomy.revision),
        target: TaxonomyTarget::Active,
    };
    let removed = applied(&active, reset(&active, &request).expect("reset"));

    let rediscovered = start(&removed, "job-2").expect("rediscover");

    assert_eq!(removed.active(), None);
    assert!(
        rediscovered.working.map(|working| working.version)
            > active.active().map(|taxonomy| taxonomy.version)
    );
}

#[rstest]
fn discarding_a_draft_keeps_the_active_taxonomy(active: AgentState) {
    let drafted = finish(&start(&active, "job-2").expect("rediscover"), "job-2");
    let request = ResetRequest {
        agent: "agent".into(),
        revision: drafted
            .working
            .as_ref()
            .map_or(0, |working| working.revision),
        target: TaxonomyTarget::Draft,
    };

    let discarded = applied(&drafted, reset(&drafted, &request).expect("discard"));

    assert_eq!(discarded.under_review(), None);
    assert_eq!(discarded.active(), active.active());
}

#[rstest]
fn a_stale_browser_edit_cannot_overwrite_a_newer_one(drafted: AgentState) {
    let first = applied(
        &drafted,
        edit_task(&drafted, "a", &rename(&drafted, "Fix flaky tests")).expect("first edit"),
    );

    let stale = edit_task(&first, "a", &rename(&drafted, "Something else"));
    let stale_activation = activate(&first, &activation(&drafted, false), now());

    assert_eq!(stale, Err(TransitionError::Stale));
    assert_eq!(stale_activation, Err(TransitionError::Stale));
    assert_eq!(
        first.working.map(|working| working.tasks[0].name.clone()),
        Some("Fix flaky tests".to_owned())
    );
}

#[rstest]
#[case::blank("  ", Err(TransitionError::InvalidEdit))]
#[case::renamed(" Fix flaky tests ", Ok("Fix flaky tests"))]
fn draft_edits_trim_and_validate_names(
    drafted: AgentState,
    #[case] name: &str,
    #[case] expected: Result<&str, TransitionError>,
) {
    let result = edit_task(&drafted, "a", &rename(&drafted, name)).map(|changes| {
        changes
            .working
            .map(|working| working.tasks[0].name.clone())
            .unwrap_or_default()
    });

    assert_eq!(result.as_deref().map_err(Clone::clone), expected);
}

#[rstest]
fn a_finished_discovery_records_its_range_and_actual_sample(enabled: AgentState) {
    let started = start(&enabled, "job").expect("start");
    let claimed = claim(started.working.as_ref().expect("working"), now()).expect("claim");
    let point = DiscoveryPoint {
        team_id: "team".into(),
        api_key_hash: "key".into(),
        trace_id: "trace".into(),
        task_id: Some("a".into()),
        x: 0.0,
        y: 0.0,
    };

    let done = complete(
        Some(claimed.clone()),
        "job",
        1,
        Ok((vec![task("a")], vec![point.clone(), point.clone()])),
        later(7),
    )
    .expect("draft");

    assert_eq!(done.status, TaxonomyStatus::Draft);
    assert_eq!(done.revision, claimed.revision + 1);
    assert_eq!(done.job, None);
    assert_eq!(done.tasks, vec![task("a")]);
    assert_eq!(done.points, vec![point.clone(), point]);
    assert_eq!(done.discovered_at, Some(later(7)));
    assert_eq!(done.error, None);
    assert_eq!(
        done.discovery,
        Some(DiscoveryRun {
            start_ms: 1_000,
            end_ms: 9_000,
            requested_runs: 100,
            sampled_runs: 2
        })
    );
}

#[rstest]
fn an_older_attempt_cannot_finish_a_reclaimed_job(enabled: AgentState) {
    let started = start(&enabled, "job").expect("start");
    let first = claim(started.working.as_ref().expect("working"), now()).expect("first claim");
    let reclaimed_at = now() + LEASE + Duration::seconds(1);
    let second = claim(&first, reclaimed_at).expect("reclaim");
    let leases = [&first, &second].map(|claimed| {
        claimed
            .job
            .as_ref()
            .map(|job| (job.attempts, job.lease_until))
    });
    let reclaimed_revision = second.revision;

    let late = complete(
        Some(second.clone()),
        "job",
        1,
        Ok((vec![task("a")], Vec::new())),
        now(),
    );
    let current = complete(
        Some(second),
        "job",
        2,
        Ok((vec![task("a")], Vec::new())),
        now(),
    );

    assert_eq!(
        leases,
        [
            Some((1, Some(now() + LEASE))),
            Some((2, Some(reclaimed_at + LEASE)))
        ]
    );
    assert_eq!(reclaimed_revision, first.revision + 1);
    assert_eq!(late, Err(TransitionError::Stale));
    assert_eq!(
        current.map(|taxonomy| taxonomy.status),
        Ok(TaxonomyStatus::Draft)
    );
}

#[rstest]
fn a_failed_discovery_keeps_its_reason_and_releases_the_job(enabled: AgentState) {
    let started = start(&enabled, "job").expect("start");
    let claimed = claim(started.working.as_ref().expect("working"), now()).expect("claim");

    let failed = complete(
        Some(claimed.clone()),
        "job",
        1,
        Err("the embedding model call failed".into()),
        now(),
    )
    .expect("failed");

    assert_eq!(failed.status, TaxonomyStatus::Failed);
    assert_eq!(
        failed.error.as_deref(),
        Some("the embedding model call failed")
    );
    assert_eq!(failed.job, None);
    assert_eq!(failed.revision, claimed.revision + 1);
    assert!(failed.tasks.is_empty());
    assert_eq!(failed.discovery, None);
    assert_eq!(claim(&failed, now()), None);
}

#[rstest]
#[case::another_job("job-2", true)]
#[case::no_taxonomy("job", false)]
fn a_result_for_a_job_that_is_not_current_is_dropped(
    enabled: AgentState,
    #[case] job_id: &str,
    #[case] has_taxonomy: bool,
) {
    let started = start(&enabled, "job").expect("start");
    let claimed = claim(started.working.as_ref().expect("working"), now()).expect("claim");

    let result = complete(
        has_taxonomy.then_some(claimed),
        job_id,
        1,
        Ok((vec![task("a")], Vec::new())),
        now(),
    );

    assert_eq!(result, Err(TransitionError::Stale));
}

#[rstest]
fn a_discarded_discovery_cannot_be_claimed_or_finished(enabled: AgentState) {
    let started = start(&enabled, "job").expect("start");
    let claimed = claim(started.working.as_ref().expect("working"), now()).expect("claim");
    let running = AgentState {
        working: Some(claimed.clone()),
        ..started
    };
    let discarded = applied(
        &running,
        reset(
            &running,
            &ResetRequest {
                agent: "agent".into(),
                revision: claimed.revision,
                target: TaxonomyTarget::Draft,
            },
        )
        .expect("discard"),
    );
    let cleared = discarded.working.clone().expect("cleared");

    assert_eq!(cleared.job, None);
    assert_eq!(claim(&cleared, later(60)), None);
    assert_eq!(
        complete(
            Some(cleared),
            "job",
            1,
            Ok((vec![task("a")], Vec::new())),
            now()
        ),
        Err(TransitionError::Stale)
    );
}

#[rstest]
#[case::last_attempt_still_leased(2, Err(TransitionError::Running))]
#[case::last_attempt_lease_expired(3, Ok(()))]
fn the_last_attempt_blocks_a_new_discovery_until_its_lease_ends(
    enabled: AgentState,
    #[case] leases_later: i32,
    #[case] expected: Result<(), TransitionError>,
) {
    let after = |leases: i32| now() + LEASE * leases + Duration::seconds(1);
    let started = start(&enabled, "job").expect("start");
    let first = claim(started.working.as_ref().expect("working"), now()).expect("first");
    let second = claim(&first, after(1)).expect("second");
    let third = claim(&second, after(2)).expect("third");
    let running = AgentState {
        working: Some(third),
        ..enabled
    };

    let restarted = start_discovery(
        &running,
        "tax",
        &shown(&running),
        ELIGIBLE,
        "job-2".into(),
        after(leases_later),
    );

    assert_eq!(restarted.map(|_| ()), expected);
}

#[rstest]
fn a_held_lease_is_not_reclaimed_and_exhausted_jobs_fail(enabled: AgentState) {
    let started = start(&enabled, "job").expect("start");
    let first = claim(started.working.as_ref().expect("working"), now()).expect("first claim");
    let after = |leases: i32| now() + LEASE * leases + Duration::seconds(1);
    let second = claim(&first, after(1)).expect("second");
    let third = claim(&second, after(2)).expect("third");
    let exhausted = claim(&third, after(3)).expect("exhausted");

    assert_eq!(claim(&first, now()), None);
    assert_eq!(exhausted.status, TaxonomyStatus::Failed);
    assert_eq!(exhausted.job, None);
    assert_eq!(exhausted.revision, third.revision + 1);
    assert_eq!(claim(&exhausted, after(4)), None);
}

fn continuous_request(state: &AgentState) -> ProfileStartRequest {
    ProfileStartRequest {
        agent: "agent".into(),
        revision: state
            .settings
            .as_ref()
            .map_or(0, |settings| settings.revision),
        models: choice(),
        start_ms: 1_000,
        reclassify: false,
    }
}

#[rstest]
fn continuous_start_persists_without_traffic() {
    let state = AgentState::default();
    let started = applied(
        &state,
        start_continuous(&state, &continuous_request(&state), &options(), now()).expect("start"),
    );
    let saved = started.settings.as_ref().expect("settings");
    assert!(started.enabled());
    assert_eq!(
        saved.automation.as_ref().expect("automation").start_ms,
        1_000
    );
    assert_eq!(saved.models, choice());
    assert!(started.working.is_none());
    assert!(started.active.is_none());
    assert_eq!(
        start_continuous(&started, &continuous_request(&state), &options(), now()),
        Err(TransitionError::Stale)
    );
}

#[rstest]
fn continuous_resume_preserves_results_and_catches_up(active: AgentState) {
    let started = applied(
        &active,
        start_continuous(&active, &continuous_request(&active), &options(), now()).expect("start"),
    );
    let paused = applied(
        &started,
        update_settings(
            &started,
            &update(&started, false, choice()),
            &options(),
            later(5),
        )
        .expect("pause"),
    );
    let request = ProfileStartRequest {
        start_ms: later(10).timestamp_millis(),
        ..continuous_request(&paused)
    };
    let resumed = applied(
        &paused,
        start_continuous(&paused, &request, &options(), later(10)).expect("resume"),
    );
    let before = started.active().expect("active");
    let after = resumed.active().expect("active");
    assert_eq!(after.tasks, before.tasks);
    assert_eq!(after.points, before.points);
    assert_eq!(after.version, before.version);
    assert_eq!(
        after.windows,
        vec![ClassificationWindow {
            start_ms: 1_000,
            end_ms: None
        }]
    );
}

#[rstest]
#[case::resume(false)]
#[case::reclassify(true)]
fn continuous_start_preserves_a_completed_rediscovery(
    active: AgentState,
    #[case] reclassify: bool,
) {
    let drafted = finish(&start(&active, "job-2").expect("rediscover"), "job-2");
    let paused = applied(
        &drafted,
        update_settings(
            &drafted,
            &update(&drafted, false, choice()),
            &options(),
            later(1),
        )
        .expect("pause"),
    );
    let request = ProfileStartRequest {
        reclassify,
        ..continuous_request(&paused)
    };
    let resumed = applied(
        &paused,
        start_continuous(&paused, &request, &options(), later(2)).expect("start"),
    );
    assert_eq!(resumed.under_review(), drafted.under_review());
    let draft = resumed.under_review().expect("draft");
    let current = resumed.active().expect("active");
    assert_eq!(current.tasks, active.active().expect("original").tasks);
    assert_eq!(current.version > draft.version, reclassify);

    let activated = activated(&resumed, false);
    assert_eq!(activated.active().expect("replacement").tasks, draft.tasks);
    assert!(activated.active().expect("replacement").version > current.version);
}

#[rstest]
fn publishing_a_preserved_rediscovery_uses_the_current_classifier(active: AgentState) {
    let drafted = finish(&start(&active, "job-2").expect("rediscover"), "job-2");
    let mut options = options();
    let classifier = "typesafe/alternate";
    options.classification.push(classifier.into());
    let request = ProfileStartRequest {
        models: DiscoveryModelChoice {
            classification: classifier.into(),
            ..choice()
        },
        ..continuous_request(&drafted)
    };
    let switched = applied(
        &drafted,
        start_continuous(&drafted, &request, &options, later(1)).expect("switch classifier"),
    );
    assert_eq!(switched.under_review(), drafted.under_review());
    assert_eq!(
        switched.active().expect("active").models.decision,
        classifier
    );

    let published = activated(&switched, true);
    let replacement = published.active().expect("replacement");
    let draft = drafted.under_review().expect("draft");
    assert_eq!(replacement.models.decision, classifier);
    assert_eq!(replacement.models.embedding, draft.models.embedding);
    assert_eq!(replacement.tasks, draft.tasks);
}

#[rstest]
fn continuous_resume_keeps_the_paused_discovery_sample(enabled: AgentState) {
    let started = applied(
        &enabled,
        start_continuous(&enabled, &continuous_request(&enabled), &options(), now())
            .expect("start"),
    );
    let discovering = start(&started, "initial-job").expect("discover");
    let paused = applied(
        &discovering,
        update_settings(
            &discovering,
            &update(&discovering, false, choice()),
            &options(),
            later(1),
        )
        .expect("pause"),
    );
    let resumed = applied(
        &paused,
        start_continuous(&paused, &continuous_request(&paused), &options(), later(2))
            .expect("resume"),
    );
    let before = paused.working.as_ref().expect("paused");
    let after = resumed.working.as_ref().expect("resumed");
    assert_eq!(after.job, before.job);
    assert_eq!(after.progress, before.progress);
    assert_eq!(after.status, TaxonomyStatus::Discovering);
    assert!(claim(after, later(2)).is_some());
    assert_eq!(
        start_continuous(
            &resumed,
            &continuous_request(&resumed),
            &options(),
            later(3)
        ),
        Err(TransitionError::Running)
    );
}

#[rstest]
fn explicit_retry_reclassifies_without_resetting_categories(active: AgentState) {
    let request = ProfileStartRequest {
        reclassify: true,
        ..continuous_request(&active)
    };
    let retried = applied(
        &active,
        start_continuous(&active, &request, &options(), now()).expect("retry"),
    );
    let before = active.active().expect("active");
    let after = retried.active().expect("active");
    assert_eq!(after.version, before.version + 1);
    assert_eq!(after.tasks, before.tasks);
    assert_eq!(after.points, before.points);
}

#[rstest]
fn changing_the_map_model_requires_explicit_rediscovery(active: AgentState) {
    let request = ProfileStartRequest {
        models: DiscoveryModelChoice {
            discovery: "claude-sonnet".into(),
            ..choice()
        },
        ..continuous_request(&active)
    };
    assert_eq!(
        start_continuous(&active, &request, &options(), now()),
        Err(TransitionError::ChangedMapModels)
    );
}

#[rstest]
#[case::rename_only("Debugging", "", 0)]
#[case::change_membership("Debugging", "Investigate failed tests", 1)]
fn editing_categories_preserves_positions_and_reclassifies_only_membership_changes(
    active: AgentState,
    #[case] name: &str,
    #[case] description: &str,
    #[case] generation_change: u32,
) {
    let before = active.active().expect("active");
    let edited = TaskDefinition {
        name: name.into(),
        description: description.into(),
        required_capabilities: vec![lens_contract::profiles::Capability::Vision],
        ..before.tasks[0].clone()
    };
    let request = CategoryUpdate {
        agent: "agent".into(),
        revision: before.revision,
        tasks: vec![edited.clone()],
    };
    let result = applied(&active, update_categories(&active, &request).expect("edit"));
    let after = result.active().expect("active");
    assert_eq!(after.tasks, vec![edited]);
    assert_eq!(after.points, before.points);
    assert_eq!(after.version, before.version + generation_change);
    assert_eq!(
        update_categories(&result, &request),
        Err(TransitionError::Stale)
    );
}

#[rstest]
fn removing_all_categories_keeps_classification_active(active: AgentState) {
    let before = active.active().expect("active");
    let request = CategoryUpdate {
        agent: "agent".into(),
        revision: before.revision,
        tasks: vec![],
    };
    let result = applied(
        &active,
        update_categories(&active, &request).expect("remove"),
    );
    let after = result.active().expect("active");
    assert!(after.tasks.is_empty());
    assert_eq!(after.windows, before.windows);
    assert_eq!(after.version, before.version + 1);
}

fn work_type(name: &str) -> WorkType {
    WorkType {
        name: name.into(),
        description: format!("Runs about {name}"),
    }
}

fn work_types(state: &AgentState, names: &[&str]) -> WorkTypesRequest {
    WorkTypesRequest {
        agent: "agent".into(),
        revision: state
            .settings
            .as_ref()
            .map_or(0, |settings| settings.revision),
        classification: " typesafe/jev-latest ".into(),
        start_ms: 1_000,
        work_types: names.iter().copied().map(work_type).collect(),
    }
}

#[rstest]
fn work_types_start_classification_with_only_a_classification_model() {
    let state = AgentState::default();
    let started = applied(
        &state,
        start_work_types(
            &state,
            "taxonomy",
            &work_types(&state, &[" Coding ", "Bug fixes"]),
            &options(),
            now(),
        )
        .expect("start"),
    );

    let active = started.active().expect("active");
    assert!(started.enabled());
    assert_eq!(
        active
            .tasks
            .iter()
            .map(|task| (task.name.as_str(), task.description.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("Coding", "Runs about  Coding"),
            ("Bug fixes", "Runs about Bug fixes")
        ]
    );
    assert_ne!(active.tasks[0].task_id, active.tasks[1].task_id);
    assert_eq!(active.models.decision, "typesafe/jev-latest");
    assert_eq!(active.models.distill, "");
    assert_eq!(
        active.windows,
        vec![ClassificationWindow {
            start_ms: 1_000,
            end_ms: None
        }]
    );
    assert_eq!(
        started
            .settings
            .as_ref()
            .and_then(|settings| settings.automation.as_ref())
            .map(|automation| automation.start_ms),
        Some(1_000)
    );
}

#[rstest]
fn work_types_do_not_replace_categories_an_agent_already_has(active: AgentState) {
    assert_eq!(
        start_work_types(
            &active,
            "taxonomy",
            &work_types(&active, &["Coding"]),
            &options(),
            now()
        ),
        Err(TransitionError::AlreadyActive)
    );
}

#[rstest]
#[case::no_work_types(&[], "typesafe/jev-latest", 0, TransitionError::InvalidEdit)]
#[case::blank_name(&["  "], "typesafe/jev-latest", 0, TransitionError::InvalidEdit)]
#[case::duplicate_name(&["Coding", "coding"], "typesafe/jev-latest", 0, TransitionError::InvalidEdit)]
#[case::no_model(&["Coding"], " ", 0, TransitionError::Unconfigured)]
#[case::unknown_model(
    &["Coding"],
    "missing",
    0,
    TransitionError::UnavailableModel(ModelRole::Classification)
)]
#[case::stale_form(&["Coding"], "typesafe/jev-latest", 9, TransitionError::Stale)]
fn work_types_are_validated_before_anything_is_saved(
    #[case] names: &[&str],
    #[case] classification: &str,
    #[case] revision: u32,
    #[case] expected: TransitionError,
) {
    let state = AgentState::default();
    let request = WorkTypesRequest {
        classification: classification.into(),
        revision,
        ..work_types(&state, names)
    };

    assert_eq!(
        start_work_types(&state, "taxonomy", &request, &options(), now()),
        Err(expected)
    );
}

#[rstest]
#[case::before_the_epoch(-1)]
#[case::in_the_future(later(10).timestamp_millis())]
fn work_types_reject_a_start_that_has_not_passed(#[case] start_ms: i64) {
    let state = AgentState::default();
    let request = WorkTypesRequest {
        start_ms,
        ..work_types(&state, &["Coding"])
    };

    assert_eq!(
        start_work_types(&state, "taxonomy", &request, &options(), now()),
        Err(TransitionError::InvalidStart)
    );
}

#[rstest]
fn discovery_models_can_be_added_after_starting_from_work_types() {
    let state = AgentState::default();
    let started = applied(
        &state,
        start_work_types(
            &state,
            "taxonomy",
            &work_types(&state, &["Coding"]),
            &options(),
            now(),
        )
        .expect("start"),
    );

    let upgraded = applied(
        &started,
        start_continuous(
            &started,
            &continuous_request(&started),
            &options(),
            later(1),
        )
        .expect("add discovery models"),
    );

    assert_eq!(upgraded.active().expect("active").tasks[0].name, "Coding");
    assert_eq!(upgraded.models().expect("models").distill, "claude-haiku");
}
