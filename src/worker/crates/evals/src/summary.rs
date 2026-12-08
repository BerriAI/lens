use std::collections::{BTreeMap, BTreeSet};

use lens_contract::eval::{Gate, Scorer, ScorerCheck, Summary, scorer_names};

use crate::{
    Error, Result,
    baseline::{Baseline, CaseVerdict, Diffs, compare},
    gate::{GateFacts, check_gate},
    scorer::Judge,
    verdict::{Trial, majority, score_trial},
};

#[derive(Clone, Debug, PartialEq)]
pub struct CaseInput {
    pub case_id: String,
    pub critical: bool,
    pub trials: Vec<Trial>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RunInput {
    pub revision: u64,
    pub url: String,
    pub trials: usize,
    pub scorers: Vec<Scorer>,
    pub gate: Gate,
    pub cases: Vec<CaseInput>,
    pub baseline: Option<Baseline>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Evaluation {
    pub summary: Summary,
    pub verdicts: BTreeMap<String, bool>,
    pub judge_checks: BTreeMap<String, Vec<Vec<ScorerCheck>>>,
    pub resolved_traces: BTreeMap<String, Vec<lens_contract::feedback::TraceIdentity>>,
}

struct CaseScore {
    passed: bool,
    errors: usize,
    scorer_passes: Vec<usize>,
    judge_checks: Vec<Vec<ScorerCheck>>,
    cost: f64,
}

async fn score_case<J: Judge>(
    run: &RunInput,
    names: &[String],
    case: &CaseInput,
    judge: &J,
) -> Result<CaseScore> {
    let mut passing = 0;
    let mut errors = 0;
    let mut scorer_passes = vec![0; run.scorers.len()];
    let mut judge_checks = Vec::with_capacity(run.trials);
    for index in 0..run.trials {
        let Some(checks) = score_trial(
            &run.scorers,
            names,
            &case.case_id,
            case.trials.get(index),
            judge,
        )
        .await?
        else {
            errors += 1;
            judge_checks.push(Vec::new());
            continue;
        };
        passing += usize::from(checks.iter().all(|check| check.passed));
        scorer_passes
            .iter_mut()
            .zip(&checks)
            .for_each(|(count, check)| *count += usize::from(check.passed));
        judge_checks.push(
            checks
                .into_iter()
                .filter(|check| check.judge.is_some())
                .collect(),
        );
    }
    Ok(CaseScore {
        passed: majority(passing, run.trials),
        errors,
        scorer_passes,
        judge_checks,
        cost: case.trials.iter().map(Trial::cost).sum(),
    })
}

fn validate(run: &RunInput) -> Result<()> {
    if run.cases.is_empty() || run.trials == 0 {
        return Err(Error::EmptyRun);
    }
    let mut seen = BTreeSet::new();
    if let Some(case) = run
        .cases
        .iter()
        .find(|case| !seen.insert(case.case_id.as_str()))
    {
        return Err(Error::DuplicateCase {
            case_id: case.case_id.clone(),
        });
    }
    match run.cases.iter().find(|case| case.trials.len() > run.trials) {
        Some(case) => Err(Error::ExtraTrials {
            case_id: case.case_id.clone(),
            received: case.trials.len(),
            expected: run.trials,
        }),
        None => Ok(()),
    }
}

pub async fn evaluate<J: Judge>(run: &RunInput, judge: &J) -> Result<Evaluation> {
    validate(run)?;
    let names = scorer_names(&run.scorers);
    let mut scored = Vec::with_capacity(run.cases.len());
    for case in &run.cases {
        scored.push(score_case(run, &names, case, judge).await?);
    }
    let total = run.cases.len();
    let passed = scored.iter().filter(|case| case.passed).count();
    let pass_rate = passed as f64 / total as f64;
    let cost_per_case = scored.iter().map(|case| case.cost).sum::<f64>() / total as f64;
    let scores: BTreeMap<String, f64> = names
        .into_iter()
        .enumerate()
        .map(|(index, key)| {
            let passes: usize = scored.iter().map(|case| case.scorer_passes[index]).sum();
            (key, passes as f64 / (total * run.trials) as f64)
        })
        .collect();
    let verdicts: Vec<CaseVerdict<'_>> = run
        .cases
        .iter()
        .zip(&scored)
        .map(|(case, score)| CaseVerdict {
            case_id: &case.case_id,
            critical: case.critical,
            passed: score.passed,
        })
        .collect();
    let Diffs { regressions, fixed } = compare(run.baseline.as_ref(), &run.url, &verdicts);
    let gate = check_gate(
        &run.gate,
        &GateFacts {
            has_baseline: run.baseline.is_some(),
            revision: run.revision,
            regressions: regressions.len(),
            critical_regressions: regressions.iter().filter(|diff| diff.critical).count(),
            pass_rate,
            cost_per_case,
            scores: &scores,
        },
    );
    Ok(Evaluation {
        resolved_traces: BTreeMap::new(),
        verdicts: verdicts
            .iter()
            .map(|case| (case.case_id.to_owned(), case.passed))
            .collect(),
        summary: Summary {
            passed: passed as u64,
            total: total as u64,
            pass_rate,
            cost_per_case,
            scores,
            errors: scored.iter().map(|case| case.errors as u64).sum(),
            baseline_run_id: run
                .baseline
                .as_ref()
                .map(|baseline| baseline.run_id.clone()),
            baseline_version: run
                .baseline
                .as_ref()
                .map(|baseline| baseline.version.clone()),
            regressions,
            fixed,
            gate,
        },
        judge_checks: run
            .cases
            .iter()
            .zip(scored)
            .map(|(case, score)| (case.case_id.clone(), score.judge_checks))
            .collect(),
    })
}
