use std::collections::HashSet;

use lens_contract::profiles::{
    CategoryUpdate, ClassificationWindow, DiscoveryModelChoice, DiscoveryModelOptions,
    ProfileAutomation, ProfileSettings, ProfileStartRequest, TaskDefinition, Taxonomy,
    TaxonomyModels, TaxonomyStatus, WorkTypesRequest,
};

use super::{
    AgentState, Changes, ModelRole, NAME_LIMIT, TEXT_LIMIT, TransitionError, cleared, next,
    validate_models,
};

const MAX_TASKS: usize = 254;

pub fn start(
    state: &AgentState,
    request: &ProfileStartRequest,
    options: &DiscoveryModelOptions,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Changes, TransitionError> {
    let settings = state.settings.clone().unwrap_or_default();
    if settings.revision != request.revision {
        return Err(TransitionError::Stale);
    }
    let discovering = state
        .under_review()
        .filter(|draft| draft.status == TaxonomyStatus::Discovering);
    if settings.enabled && discovering.is_some() {
        return Err(TransitionError::Running);
    }
    validate_models(&request.models, options)?;
    if request.start_ms < 0 || request.start_ms > now.timestamp_millis() {
        return Err(TransitionError::InvalidSize);
    }
    let start_ms = settings
        .automation
        .as_ref()
        .map_or(request.start_ms, |automation| automation.start_ms);
    let previous = state.active();
    let active = previous.or_else(|| {
        state
            .under_review()
            .filter(|draft| draft.status == TaxonomyStatus::Draft && !draft.tasks.is_empty())
    });
    let models = lens_contract::profiles::TaxonomyModels {
        distill: request.models.discovery.clone(),
        synthesis: request.models.discovery.clone(),
        embedding: request.models.embedding.clone(),
        decision: request.models.classification.clone(),
    };
    if active.is_some_and(|active| {
        !active.models.distill.is_empty()
            && (active.models.distill != models.distill
                || active.models.embedding != models.embedding)
    }) {
        return Err(TransitionError::ChangedMapModels);
    }
    let activated = active.map(|active| {
        let classifier_changed = active.models.decision != models.decision;
        next(Taxonomy {
            status: TaxonomyStatus::Frozen,
            version: if classifier_changed || request.reclassify {
                state.generation().saturating_add(1)
            } else {
                active.version
            },
            models: models.clone(),
            windows: vec![ClassificationWindow {
                start_ms,
                end_ms: None,
            }],
            frozen_at: active.frozen_at.or(Some(now)),
            ..active.clone()
        })
    });
    Ok(Changes {
        working: discovering
            .map(|draft| {
                next(Taxonomy {
                    models,
                    ..draft.clone()
                })
            })
            .or_else(|| {
                state.under_review().and_then(|working| {
                    (working.status == TaxonomyStatus::Failed || previous.is_none())
                        .then(|| cleared(working))
                })
            }),
        active: activated,
        settings: Some(ProfileSettings {
            agent: request.agent.clone(),
            enabled: true,
            models: request.models.clone(),
            revision: settings.revision.saturating_add(1),
            updated_at: Some(now),
            automation: Some(ProfileAutomation { start_ms }),
        }),
    })
}

/// Classifies new runs into a caller-supplied list of work types. Only the classification model
/// is needed: there is no discovery sample and no similarity map.
pub fn start_work_types(
    state: &AgentState,
    taxonomy_id: &str,
    request: &WorkTypesRequest,
    options: &DiscoveryModelOptions,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<Changes, TransitionError> {
    let settings = state.settings.clone().unwrap_or_default();
    if settings.revision != request.revision {
        return Err(TransitionError::Stale);
    }
    if state.active().is_some() {
        return Err(TransitionError::AlreadyActive);
    }
    if state
        .under_review()
        .is_some_and(|draft| draft.status == TaxonomyStatus::Discovering)
    {
        return Err(TransitionError::Running);
    }
    let classification = request.classification.trim();
    if classification.is_empty() {
        return Err(TransitionError::Unconfigured);
    }
    if !options
        .classification
        .iter()
        .any(|alias| alias == classification)
    {
        return Err(TransitionError::UnavailableModel(ModelRole::Classification));
    }
    if request.start_ms < 0 || request.start_ms > now.timestamp_millis() {
        return Err(TransitionError::InvalidStart);
    }
    let mut names = HashSet::new();
    let tasks: Vec<TaskDefinition> = request
        .work_types
        .iter()
        .map(|work_type| TaskDefinition {
            task_id: uuid::Uuid::new_v4().to_string(),
            name: work_type.name.trim().to_owned(),
            description: work_type.description.trim().to_owned(),
            inclusion_criteria: String::new(),
            exclusion_criteria: String::new(),
            required_capabilities: Vec::new(),
            example_trace_ids: Vec::new(),
        })
        .collect();
    if tasks.is_empty()
        || tasks.len() > MAX_TASKS
        || tasks.iter().any(|task| {
            task.name.is_empty()
                || task.name.chars().count() > NAME_LIMIT
                || task.description.chars().count() > TEXT_LIMIT
                || !names.insert(task.name.to_lowercase())
        })
    {
        return Err(TransitionError::InvalidEdit);
    }
    Ok(Changes {
        working: state.under_review().map(cleared),
        active: Some(Taxonomy {
            taxonomy_id: taxonomy_id.to_owned(),
            agent: request.agent.clone(),
            version: state.generation().saturating_add(1),
            revision: state
                .active
                .as_ref()
                .map_or(1, |active| active.revision.saturating_add(1)),
            status: TaxonomyStatus::Frozen,
            tasks,
            points: Vec::new(),
            job: None,
            discovered_at: None,
            frozen_at: Some(now),
            error: None,
            models: TaxonomyModels {
                distill: String::new(),
                embedding: String::new(),
                synthesis: String::new(),
                decision: classification.to_owned(),
            },
            discovery: None,
            windows: vec![ClassificationWindow {
                start_ms: request.start_ms,
                end_ms: None,
            }],
            projection: None,
            progress: None,
        }),
        settings: Some(ProfileSettings {
            agent: request.agent.clone(),
            enabled: true,
            models: DiscoveryModelChoice {
                classification: classification.to_owned(),
                ..settings.models
            },
            revision: settings.revision.saturating_add(1),
            updated_at: Some(now),
            automation: Some(ProfileAutomation {
                start_ms: request.start_ms,
            }),
        }),
    })
}

pub fn categories(
    state: &AgentState,
    request: &CategoryUpdate,
) -> Result<Changes, TransitionError> {
    let active = state.active().ok_or(TransitionError::NotActive)?;
    if active.revision != request.revision {
        return Err(TransitionError::Stale);
    }
    if request.tasks.len() > MAX_TASKS {
        return Err(TransitionError::InvalidEdit);
    }
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    let mut tasks = request.tasks.clone();
    for task in &mut tasks {
        task.name = task.name.trim().to_owned();
        task.description = task.description.trim().to_owned();
        if task.task_id.is_empty() {
            task.task_id = uuid::Uuid::new_v4().to_string();
        } else if !active.tasks.iter().any(|old| old.task_id == task.task_id) {
            return Err(TransitionError::MissingTask);
        }
        if task.name.is_empty()
            || task.name.chars().count() > NAME_LIMIT
            || [
                &task.description,
                &task.inclusion_criteria,
                &task.exclusion_criteria,
            ]
            .iter()
            .any(|text| text.chars().count() > TEXT_LIMIT)
            || !ids.insert(task.task_id.clone())
            || !names.insert(task.name.to_lowercase())
        {
            return Err(TransitionError::InvalidEdit);
        }
        task.example_trace_ids.retain(|id| {
            active
                .tasks
                .iter()
                .any(|old| old.example_trace_ids.contains(id))
        });
    }
    let same_membership = tasks.len() == active.tasks.len()
        && tasks.iter().all(|task| {
            active.tasks.iter().any(|old| {
                old.task_id == task.task_id
                    && old.description == task.description
                    && old.inclusion_criteria == task.inclusion_criteria
                    && old.exclusion_criteria == task.exclusion_criteria
            })
        });
    Ok(Changes {
        active: Some(next(Taxonomy {
            tasks,
            version: if same_membership {
                active.version
            } else {
                state.generation().saturating_add(1)
            },
            ..active.clone()
        })),
        ..Changes::default()
    })
}
