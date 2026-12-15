#![forbid(unsafe_code)]

pub mod alert_rules;
pub mod datasets;
mod error;
pub mod evals;
pub mod github;
pub mod ingestion;
mod insert;
pub mod investigations;
mod mcp;
mod migrate;
mod read;
mod replication;
pub mod sessions;
pub mod signal_alerts;
pub mod signals;
pub mod state;
pub mod workspace;

pub use error::{Error, EvalError};
pub use insert::{insert_compressed_rows, insert_encoded_rows};
pub use migrate::{
    ClickHouseMigrate, execute_parameterized_statement, execute_statement, storage_error,
};
pub use read::{
    ADHOC_QUERY_LIMITS, Parameter, Query, READ_LIMITS, ReadLimits, execute_read,
    execute_read_with_limits, fetch, fetch_json,
};
use url::Url;

#[derive(Clone)]
pub struct Connection {
    url: Url,
    restricted_reader: bool,
    replicas: Option<u32>,
}

impl Connection {
    pub fn parse(value: &str) -> Result<Self, Error> {
        let url = Url::parse(value).map_err(|_| Error::InvalidUrl)?;
        if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
            return Err(Error::InvalidUrl);
        }
        let (url, replicas) = replication::configure(url)?;
        Ok(Self {
            url,
            replicas,
            restricted_reader: false,
        })
    }

    pub fn configured(
        url: &str,
        database: &str,
        user: &str,
        password: &str,
    ) -> Result<Self, Error> {
        let mut connection = Self::parse(url)?;
        connection
            .url
            .set_username(user)
            .map_err(|_| Error::InvalidUrl)?;
        connection
            .url
            .set_password(Some(password))
            .map_err(|_| Error::InvalidUrl)?;
        let pairs: Vec<_> = connection
            .url
            .query_pairs()
            .filter(|(key, _)| !matches!(key.as_ref(), "database" | "user" | "password"))
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        connection
            .url
            .query_pairs_mut()
            .clear()
            .extend_pairs(pairs)
            .append_pair("database", database);
        Ok(connection)
    }

    pub fn configured_reader(
        url: &str,
        database: &str,
        user: &str,
        password: &str,
    ) -> Result<Self, Error> {
        let connection = Self::configured(url, database, user, password)?;
        Ok(Self {
            restricted_reader: true,
            ..connection
        })
    }

    pub fn writer(url: &str) -> Result<Self, Error> {
        let mut connection = Self::parse(url)?;
        let pairs: Vec<_> = connection
            .url
            .query_pairs()
            .filter(|(key, _)| !matches!(key.as_ref(), "database" | "readonly" | "query"))
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        connection.url.query_pairs_mut().clear().extend_pairs(pairs);
        Ok(connection)
    }

    pub fn reader(url: &str, database: &str) -> Result<Self, Error> {
        let mut connection = Self::parse(url)?;
        let pairs: Vec<_> = connection
            .url
            .query_pairs()
            .filter(|(key, _)| key != "database")
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        connection
            .url
            .query_pairs_mut()
            .clear()
            .extend_pairs(pairs)
            .append_pair("database", database);
        Ok(connection)
    }

    pub fn for_aggregation(&self) -> Self {
        let mut connection = self.clone();
        if !self.restricted_reader {
            for (name, value) in [
                ("max_threads", "1"),
                ("max_block_size", "4096"),
                ("max_bytes_before_external_group_by", "16777216"),
                ("max_bytes_before_external_sort", "16777216"),
            ] {
                if !self.url.query_pairs().any(|(key, _)| key == name) {
                    connection.url.query_pairs_mut().append_pair(name, value);
                }
            }
        }
        connection
    }

    pub fn for_span_content(&self) -> Self {
        let mut connection = self.clone();
        if !self.restricted_reader {
            for (name, value) in [
                ("max_threads", "1"),
                ("max_block_size", "64"),
                ("max_memory_usage", "536870912"),
            ] {
                if !self.url.query_pairs().any(|(key, _)| key == name) {
                    connection.url.query_pairs_mut().append_pair(name, value);
                }
            }
        }
        connection
    }

    pub fn for_backfill(&self, timeout: std::time::Duration) -> Self {
        let mut connection = self.clone();
        let limit = self
            .url
            .query_pairs()
            .filter(|(name, _)| name == "max_execution_time")
            .filter_map(|(_, value)| value.parse::<f64>().ok())
            .filter(|seconds| *seconds > 0.0)
            .fold(timeout.as_secs_f64(), f64::min);
        connection
            .url
            .query_pairs_mut()
            .clear()
            .extend_pairs(
                self.url
                    .query_pairs()
                    .filter(|(name, _)| name != "max_execution_time"),
            )
            .append_pair("max_execution_time", &limit.to_string());
        for (name, value) in [
            ("max_threads", "1"),
            ("max_insert_threads", "1"),
            ("max_block_size", "4096"),
            ("max_insert_block_size", "65536"),
            ("min_insert_block_size_rows", "65536"),
            ("min_insert_block_size_bytes", "8388608"),
            ("max_memory_usage", "536870912"),
            ("max_bytes_before_external_group_by", "67108864"),
            ("max_bytes_before_external_sort", "67108864"),
        ] {
            if !self.url.query_pairs().any(|(key, _)| key == name) {
                connection.url.query_pairs_mut().append_pair(name, value);
            }
        }
        connection
    }

    pub fn for_rollup(&self) -> Self {
        let mut connection = self.clone();
        if !self.restricted_reader && !self.url.query_pairs().any(|(key, _)| key == "max_threads") {
            connection
                .url
                .query_pairs_mut()
                .append_pair("max_threads", "2");
        }
        connection
    }

    pub fn url(&self) -> &Url {
        &self.url
    }
}

#[derive(Clone)]
pub struct Storage {
    database: String,
    writer: Connection,
    reader: Connection,
}

impl Storage {
    pub fn new(database: String, url: &str) -> Result<Self, Error> {
        if !valid_identifier(&database) {
            return Err(Error::InvalidSchema);
        }
        Ok(Self {
            writer: Connection::writer(url)?,
            reader: Connection::reader(url, &database)?,
            database,
        })
    }

    pub fn database(&self) -> &str {
        &self.database
    }

    pub fn writer(&self) -> &Connection {
        &self.writer
    }

    pub fn reader(&self) -> &Connection {
        &self.reader
    }
}

pub(crate) fn valid_identifier(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
}
