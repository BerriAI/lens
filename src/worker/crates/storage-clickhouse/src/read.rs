use std::{borrow::Cow, collections::BTreeMap, time::Duration};

use litellm_http::Client;
use serde::{Deserialize, Serialize, de::DeserializeOwned};

use crate::{Connection, Error};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReadLimits {
    pub result_rows: u64,
    pub response_bytes: usize,
    pub execution_seconds: u64,
}

pub const READ_LIMITS: ReadLimits = ReadLimits {
    result_rows: 0,
    response_bytes: 64 * 1024 * 1024,
    execution_seconds: 10,
};

pub const ADHOC_QUERY_LIMITS: ReadLimits = ReadLimits {
    result_rows: 50_000,
    ..READ_LIMITS
};

#[derive(Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Parameter {
    Text(String),
    Integer(i64),
    Unsigned(u64),
    Float(f64),
    Strings(Vec<String>),
    Integers(Vec<i64>),
}

impl Parameter {
    pub(crate) fn encoded(&self) -> String {
        match self {
            Self::Text(value) => escaped(value),
            Self::Integer(value) => value.to_string(),
            Self::Unsigned(value) => value.to_string(),
            Self::Float(value) => value.to_string(),
            Self::Strings(values) => format!(
                "[{}]",
                values
                    .iter()
                    .map(|value| format!("'{}'", escaped(value).replace('\'', "\\'")))
                    .collect::<Vec<_>>()
                    .join(",")
            ),
            Self::Integers(values) => format!(
                "[{}]",
                values
                    .iter()
                    .map(i64::to_string)
                    .collect::<Vec<_>>()
                    .join(",")
            ),
        }
    }
}

fn escaped(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('\t', "\\t")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\0', "\\0")
}

pub async fn execute_read(
    client: &Client,
    connection: &Connection,
    sql: &str,
    parameters: &BTreeMap<String, Parameter>,
) -> Result<String, Error> {
    execute_read_with_limits(client, connection, sql, parameters, READ_LIMITS).await
}

pub async fn execute_read_with_limits(
    client: &Client,
    connection: &Connection,
    sql: &str,
    parameters: &BTreeMap<String, Parameter>,
    limits: ReadLimits,
) -> Result<String, Error> {
    if sql.trim().is_empty() {
        return Err(Error::EmptySql);
    }

    let mut url = connection.url().clone();

    let existing_pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| {
            !key.starts_with("param_")
                && !matches!(
                    key.as_ref(),
                    "query"
                        | "readonly"
                        | "default_format"
                        | "max_result_rows"
                        | "result_overflow_mode"
                        | "max_execution_time"
                        | "wait_end_of_query"
                )
        })
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.query_pairs_mut().clear().extend_pairs(existing_pairs);
    if !connection.restricted_reader {
        url.query_pairs_mut()
            .append_pair("readonly", "1")
            .append_pair("max_result_rows", &limits.result_rows.to_string())
            .append_pair("result_overflow_mode", "throw")
            .append_pair("max_execution_time", &limits.execution_seconds.to_string())
            .append_pair("wait_end_of_query", "1")
            .append_pair("default_format", "JSON");
    }

    let form = parameters.iter().fold(
        reqwest::multipart::Form::new().text("query", sql.to_owned()),
        |form, (name, value)| form.text(format!("param_{name}"), value.encoded()),
    );

    let request = client
        .post(url)
        .timeout(Duration::from_secs(15))
        .multipart(form);
    let mut response = request.send().await.map_err(|_| Error::Transport)?;
    if response
        .headers()
        .get("x-clickhouse-exception-code")
        .is_some_and(|code| code == "241")
    {
        return Err(Error::MemoryLimit);
    }
    if !response.status().is_success() {
        if response
            .headers()
            .get("x-clickhouse-exception-code")
            .is_some_and(|code| code == "396")
        {
            return Err(Error::ResponseTooLarge);
        }
        return Err(Error::QueryFailed(response.status().as_u16()));
    }

    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| Error::Transport)? {
        if chunk.len() > limits.response_bytes.saturating_sub(body.len()) {
            return Err(Error::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }

    let json: serde_json::Value =
        serde_json::from_slice(&body).map_err(|_| Error::InvalidResponse)?;
    if json
        .get("exception")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|exception| exception.starts_with("Code: 241."))
    {
        return Err(Error::MemoryLimit);
    }
    if json.get("exception").is_some() || !json.get("data").is_some_and(serde_json::Value::is_array)
    {
        return Err(Error::InvalidResponse);
    }
    String::from_utf8(body).map_err(|_| Error::InvalidResponse)
}

pub trait Query {
    type Params: Serialize;
    type Row: DeserializeOwned;

    const READ_LIMITS: ReadLimits = crate::read::READ_LIMITS;
    const SQL: &'static str;

    fn sql() -> Cow<'static, str> {
        Cow::Borrowed(Self::SQL)
    }
}

#[derive(Deserialize)]
struct Rows<T> {
    data: Vec<T>,
}

fn parameters<T: Serialize>(params: &T) -> Result<BTreeMap<String, Parameter>, Error> {
    let value = serde_json::to_value(params).map_err(|_| Error::InvalidParameters)?;
    serde_json::from_value(value).map_err(|_| Error::InvalidParameters)
}

pub async fn fetch<Q: Query>(
    client: &Client,
    connection: &Connection,
    params: &Q::Params,
) -> Result<Vec<Q::Row>, Error> {
    let body = execute_read_with_limits(
        client,
        connection,
        &Q::sql(),
        &parameters(params)?,
        Q::READ_LIMITS,
    )
    .await?;
    decode_rows::<Q::Row>(&body)
}

pub async fn fetch_json<Q: Query>(
    client: &Client,
    connection: &Connection,
    params: &Q::Params,
) -> Result<String, Error> {
    let body = execute_read_with_limits(
        client,
        connection,
        &Q::sql(),
        &parameters(params)?,
        Q::READ_LIMITS,
    )
    .await?;
    decode_rows::<Q::Row>(&body)?;
    Ok(body)
}

fn decode_rows<T: DeserializeOwned>(body: &str) -> Result<Vec<T>, Error> {
    serde_json::from_str::<Rows<T>>(body)
        .map(|rows| rows.data)
        .map_err(|_| Error::InvalidResponse)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rstest::rstest;

    #[derive(Serialize)]
    struct Windows {
        starts: Vec<i64>,
        names: Vec<String>,
    }

    #[rstest]
    fn integer_arrays_bind_as_clickhouse_arrays() {
        let bound = parameters(&Windows {
            starts: vec![1_700_000_000_000, -5],
            names: vec!["it's".into()],
        })
        .expect("parameters");

        assert_eq!(bound["starts"].encoded(), "[1700000000000,-5]");
        assert_eq!(bound["names"].encoded(), "['it\\'s']");
    }
}
