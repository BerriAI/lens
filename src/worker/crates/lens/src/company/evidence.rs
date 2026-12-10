use super::analysis::read_rows;
use crate::{Error, State};
use lens_contract::signals::SignalStep;
use litellm_storage_clickhouse::Parameter;
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet, HashMap};

pub(crate) struct Session<'a> {
    pub reference: &'a str,
    pub id: &'a str,
    pub team: &'a str,
    pub started: i64,
    pub updated: i64,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct Evidence {
    pub steps: Vec<SignalStep>,
    pub hints: BTreeMap<String, [u64; 2]>,
}

#[derive(Deserialize)]
struct Row {
    reference: String,
    excerpt: u8,
    kind: String,
    name: String,
    content: String,
    request: String,
    prefix_tokens: u64,
    page_tokens: u64,
}

fn gathered(rows: Vec<Row>) -> HashMap<String, Evidence> {
    let mut found: HashMap<String, Evidence> = HashMap::new();
    for row in rows {
        let evidence = found.entry(row.reference).or_default();
        if row.prefix_tokens > 0 || row.page_tokens > 0 {
            let hint = evidence.hints.entry(row.request).or_default();
            *hint = [hint[0].max(row.prefix_tokens), hint[1].max(row.page_tokens)];
        }
        if row.excerpt != 0 {
            evidence.steps.push(SignalStep {
                kind: row.kind,
                name: row.name,
                content: row.content,
            });
        }
    }
    found
}

#[derive(Clone, Copy)]
pub(crate) enum Excerpts {
    Skip,
    Work,
    Signal,
}

pub(crate) async fn read(
    state: &State,
    sessions: &[Session<'_>],
    excerpts: Excerpts,
) -> Result<HashMap<String, Evidence>, Error> {
    let (Some(from), Some(to)) = (
        sessions.iter().map(|s| s.started).min(),
        sessions.iter().map(|s| s.updated).max(),
    ) else {
        return Ok(HashMap::new());
    };
    let texts = |values: BTreeSet<&str>| {
        Parameter::Strings(values.into_iter().map(str::to_owned).collect())
    };
    let params = BTreeMap::from([
        ("ids".into(), texts(sessions.iter().map(|s| s.id).collect())),
        (
            "teams".into(),
            texts(sessions.iter().map(|s| s.team).collect()),
        ),
        (
            "refs".into(),
            texts(sessions.iter().map(|s| s.reference).collect()),
        ),
        (
            "work".into(),
            Parameter::Unsigned(u64::from(matches!(excerpts, Excerpts::Work))),
        ),
        ("from".into(), Parameter::Integer(from)),
        ("to".into(), Parameter::Integer(to)),
        (
            "excerpts".into(),
            Parameter::Unsigned(u64::from(!matches!(excerpts, Excerpts::Skip))),
        ),
    ]);
    let reader = state.storage.config.storage().reader().for_span_content();
    Ok(gathered(
        read_rows(state, &reader, include_str!("evidence.sql"), &params).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    fn row(reference: &str, excerpt: u8, content: &str, request: &str, tokens: [u64; 2]) -> Row {
        Row {
            reference: reference.into(),
            excerpt,
            kind: "llm".into(),
            name: "chat".into(),
            content: content.into(),
            request: request.into(),
            prefix_tokens: tokens[0],
            page_tokens: tokens[1],
        }
    }

    #[rstest]
    fn rows_fold_into_ordered_excerpts_and_the_largest_hint_per_request() {
        let found = gathered(vec![
            row("a", 1, "first", "r1", [0, 0]),
            row("a", 0, "", "r1", [5000, 0]),
            row("a", 1, "last", "r1", [4096, 700]),
            row("a", 0, "", "r2", [0, 10]),
            row("b", 1, "only", "", [0, 0]),
        ]);
        let contents = |reference: &str| -> Vec<&str> {
            found[reference]
                .steps
                .iter()
                .map(|step| step.content.as_str())
                .collect()
        };
        assert_eq!(contents("a"), ["first", "last"]);
        assert_eq!(
            found["a"].hints,
            BTreeMap::from([("r1".to_owned(), [5000, 700]), ("r2".to_owned(), [0, 10])])
        );
        assert_eq!(contents("b"), ["only"]);
        assert!(found["b"].hints.is_empty());
    }
}
