use std::env;
use std::net::SocketAddr;

pub const DEFAULT_REDIS_URL: &str = "redis://localhost:6379";
pub const DEFAULT_WORKER_ENABLED: bool = true;
pub const DEFAULT_WORKER_CONCURRENCY: usize = 16;
pub const DEFAULT_WORKER_POLL_MS: u64 = 1000;
pub const DEFAULT_LEASE_SECS: u64 = 60;
pub const MAX_ENDPOINT_TIMEOUT_SECS: u64 = 30;
pub const DEFAULT_MAX_ATTEMPTS: i32 = 8;
pub const DEFAULT_RETRY_AFTER_CAP_SECS: u64 = 21_600;
pub const DEFAULT_RETRY_SCHEDULE_SECS: &[u64] = &[10, 60, 300, 1800, 7200, 21600, 43200];

/// Runtime configuration loaded from environment variables.
#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub bind_addr: SocketAddr,
    pub rust_log: String,
    pub redis_url: String,
    pub worker_enabled: bool,
    pub worker_concurrency: usize,
    pub worker_poll_ms: u64,
    pub lease_secs: u64,
    pub retry_schedule_secs: Vec<u64>,
    pub retry_after_cap_secs: u64,
}

impl Config {
    /// Load configuration from environment variables (with optional `.env` fallback).
    pub fn from_env() -> Result<Self, String> {
        let _ = dotenvy::dotenv();

        let database_url = env::var("DATABASE_URL")
            .map_err(|_| "DATABASE_URL environment variable is required".to_string())?;
        if database_url.trim().is_empty() {
            return Err("DATABASE_URL environment variable must not be empty".to_string());
        }

        let bind_raw = env::var("BIND_ADDR").unwrap_or_else(|_| "0.0.0.0:8080".to_string());
        let bind_addr: SocketAddr = bind_raw
            .parse()
            .map_err(|err| format!("Invalid BIND_ADDR '{bind_raw}': {err}"))?;

        let rust_log = env::var("RUST_LOG").unwrap_or_else(|_| "info,hookrelay=debug".to_string());

        let redis_url = env::var("REDIS_URL")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| DEFAULT_REDIS_URL.to_string());

        let worker_enabled = match env::var("WORKER_ENABLED") {
            Ok(raw) => parse_bool(&raw, "WORKER_ENABLED")?,
            Err(_) => DEFAULT_WORKER_ENABLED,
        };

        let worker_concurrency = match env::var("WORKER_CONCURRENCY") {
            Ok(raw) => parse_positive_usize(&raw, "WORKER_CONCURRENCY")?,
            Err(_) => DEFAULT_WORKER_CONCURRENCY,
        };

        let worker_poll_ms = match env::var("WORKER_POLL_MS") {
            Ok(raw) => parse_min_u64(&raw, "WORKER_POLL_MS", 10)?,
            Err(_) => DEFAULT_WORKER_POLL_MS,
        };

        let lease_secs = match env::var("LEASE_SECS") {
            Ok(raw) => parse_lease_secs(&raw)?,
            Err(_) => DEFAULT_LEASE_SECS,
        };

        let retry_schedule_secs = match env::var("RETRY_SCHEDULE_SECS") {
            Ok(raw) => parse_retry_schedule(&raw)?,
            Err(_) => DEFAULT_RETRY_SCHEDULE_SECS.to_vec(),
        };

        let retry_after_cap_secs = match env::var("RETRY_AFTER_CAP_SECS") {
            Ok(raw) => parse_min_u64(&raw, "RETRY_AFTER_CAP_SECS", 1)?,
            Err(_) => DEFAULT_RETRY_AFTER_CAP_SECS,
        };

        Ok(Self {
            database_url,
            bind_addr,
            rust_log,
            redis_url,
            worker_enabled,
            worker_concurrency,
            worker_poll_ms,
            lease_secs,
            retry_schedule_secs,
            retry_after_cap_secs,
        })
    }
}

fn parse_bool(raw: &str, name: &str) -> Result<bool, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" => Ok(true),
        "false" | "0" | "no" => Ok(false),
        _ => Err(format!(
            "Invalid {name} '{raw}': expected true/false or 1/0"
        )),
    }
}

fn parse_positive_usize(raw: &str, name: &str) -> Result<usize, String> {
    let val: usize = raw
        .trim()
        .parse()
        .map_err(|err| format!("Invalid {name} '{raw}': {err}"))?;
    if val == 0 {
        return Err(format!("{name} must be >= 1"));
    }
    Ok(val)
}

fn parse_min_u64(raw: &str, name: &str, min: u64) -> Result<u64, String> {
    let val: u64 = raw
        .trim()
        .parse()
        .map_err(|err| format!("Invalid {name} '{raw}': {err}"))?;
    if val < min {
        return Err(format!("{name} must be >= {min}"));
    }
    Ok(val)
}

pub fn parse_lease_secs(raw: &str) -> Result<u64, String> {
    let parsed = parse_min_u64(raw, "LEASE_SECS", 1)?;
    if parsed <= MAX_ENDPOINT_TIMEOUT_SECS {
        return Err(format!(
            "LEASE_SECS ({parsed}) must exceed max endpoint timeout ({MAX_ENDPOINT_TIMEOUT_SECS}s)"
        ));
    }
    Ok(parsed)
}

pub fn parse_retry_schedule(raw: &str) -> Result<Vec<u64>, String> {
    let mut values = Vec::new();
    for part in raw.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            return Err("RETRY_SCHEDULE_SECS must not contain empty entries".to_string());
        }
        let secs: u64 = trimmed
            .parse()
            .map_err(|err| format!("Invalid RETRY_SCHEDULE_SECS entry '{trimmed}': {err}"))?;
        if secs == 0 {
            return Err("RETRY_SCHEDULE_SECS entries must be >= 1".to_string());
        }
        values.push(secs);
    }
    if values.is_empty() {
        return Err("RETRY_SCHEDULE_SECS must contain at least one value".to_string());
    }
    Ok(values)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_retry_schedule_accepts_defaults_and_rejects_bad_values() {
        let parsed = parse_retry_schedule("10, 60, 300, 1800, 7200, 21600, 43200").unwrap();
        assert_eq!(parsed, DEFAULT_RETRY_SCHEDULE_SECS);
        assert!(parse_retry_schedule("").is_err());
        assert!(parse_retry_schedule("10,0,30").is_err());
        assert!(parse_retry_schedule("10,,30").is_err());
        assert!(parse_retry_schedule("10,abc").is_err());
    }

    #[test]
    fn parse_bool_and_bounds_validate_inputs() {
        assert_eq!(parse_bool("true", "WORKER_ENABLED"), Ok(true));
        assert_eq!(parse_bool("FALSE", "WORKER_ENABLED"), Ok(false));
        assert_eq!(parse_bool("1", "WORKER_ENABLED"), Ok(true));
        assert_eq!(parse_bool("0", "WORKER_ENABLED"), Ok(false));
        assert!(parse_bool("maybe", "WORKER_ENABLED").is_err());
        assert!(parse_positive_usize("0", "WORKER_CONCURRENCY").is_err());
        assert!(parse_min_u64("5", "WORKER_POLL_MS", 10).is_err());
        assert!(parse_lease_secs("30").is_err());
        assert_eq!(parse_lease_secs("31"), Ok(31));
        assert_eq!(parse_lease_secs("60"), Ok(60));
    }
}
