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
pub const DEFAULT_SSRF_ALLOWED_PORTS: &[u16] = &[80, 443];
pub const DEFAULT_ALLOW_PRIVATE_TARGETS: bool = false;
pub const DEFAULT_SSRF_REQUIRE_HTTPS: bool = false;
pub const DEFAULT_CB_FAILURE_THRESHOLD: i32 = 5;
pub const DEFAULT_CB_OPEN_SECS: u64 = 60;
pub const DEFAULT_CB_MAX_OPEN_SECS: u64 = 900;
pub const DEFAULT_SSE_MAX_CLIENTS: usize = 100;
pub const DEFAULT_RATE_LIMIT_PER_SEC: u64 = 100;

/// SSRF egress policy settings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SsrfConfig {
    pub allowed_ports: Vec<u16>,
    pub allow_private_targets: bool,
    pub require_https: bool,
    pub allow_hosts: Vec<String>,
}

impl Default for SsrfConfig {
    fn default() -> Self {
        Self {
            allowed_ports: DEFAULT_SSRF_ALLOWED_PORTS.to_vec(),
            allow_private_targets: DEFAULT_ALLOW_PRIVATE_TARGETS,
            require_https: DEFAULT_SSRF_REQUIRE_HTTPS,
            allow_hosts: Vec::new(),
        }
    }
}

/// Circuit breaker policy settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CircuitBreakerConfig {
    pub failure_threshold: i32,
    pub open_secs: u64,
    pub max_open_secs: u64,
}

impl Default for CircuitBreakerConfig {
    fn default() -> Self {
        Self {
            failure_threshold: DEFAULT_CB_FAILURE_THRESHOLD,
            open_secs: DEFAULT_CB_OPEN_SECS,
            max_open_secs: DEFAULT_CB_MAX_OPEN_SECS,
        }
    }
}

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
    pub ssrf: SsrfConfig,
    pub circuit_breaker: CircuitBreakerConfig,
    pub sse_max_clients: usize,
    pub rate_limit_per_sec: u64,
    pub metrics_token: Option<String>,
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

        let allowed_ports = match env::var("SSRF_ALLOWED_PORTS") {
            Ok(raw) => parse_allowed_ports(&raw)?,
            Err(_) => DEFAULT_SSRF_ALLOWED_PORTS.to_vec(),
        };

        let allow_private_targets = match env::var("ALLOW_PRIVATE_TARGETS") {
            Ok(raw) => parse_bool(&raw, "ALLOW_PRIVATE_TARGETS")?,
            Err(_) => DEFAULT_ALLOW_PRIVATE_TARGETS,
        };

        let require_https = match env::var("SSRF_REQUIRE_HTTPS") {
            Ok(raw) => parse_bool(&raw, "SSRF_REQUIRE_HTTPS")?,
            Err(_) => DEFAULT_SSRF_REQUIRE_HTTPS,
        };

        let allow_hosts = match env::var("SSRF_ALLOW_HOSTS") {
            Ok(raw) => parse_allow_hosts(&raw),
            Err(_) => Vec::new(),
        };

        let failure_threshold_u64 = match env::var("CB_FAILURE_THRESHOLD") {
            Ok(raw) => parse_min_u64(&raw, "CB_FAILURE_THRESHOLD", 1)?,
            Err(_) => u64::try_from(DEFAULT_CB_FAILURE_THRESHOLD).unwrap_or(5),
        };
        let failure_threshold = i32::try_from(failure_threshold_u64)
            .map_err(|_| "CB_FAILURE_THRESHOLD must fit in a 32-bit signed integer".to_string())?;

        let open_secs = match env::var("CB_OPEN_SECS") {
            Ok(raw) => parse_min_u64(&raw, "CB_OPEN_SECS", 1)?,
            Err(_) => DEFAULT_CB_OPEN_SECS,
        };

        let max_open_secs = match env::var("CB_MAX_OPEN_SECS") {
            Ok(raw) => parse_min_u64(&raw, "CB_MAX_OPEN_SECS", 1)?,
            Err(_) => DEFAULT_CB_MAX_OPEN_SECS,
        };
        if max_open_secs < open_secs {
            return Err(format!(
                "CB_MAX_OPEN_SECS ({max_open_secs}) must be >= CB_OPEN_SECS ({open_secs})"
            ));
        }

        let sse_max_clients = match env::var("SSE_MAX_CLIENTS") {
            Ok(raw) => parse_positive_usize(&raw, "SSE_MAX_CLIENTS")?,
            Err(_) => DEFAULT_SSE_MAX_CLIENTS,
        };

        let rate_limit_per_sec = match env::var("RATE_LIMIT_PER_SEC") {
            Ok(raw) => parse_min_u64(&raw, "RATE_LIMIT_PER_SEC", 1)?,
            Err(_) => DEFAULT_RATE_LIMIT_PER_SEC,
        };

        let metrics_token = env::var("METRICS_TOKEN")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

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
            ssrf: SsrfConfig {
                allowed_ports,
                allow_private_targets,
                require_https,
                allow_hosts,
            },
            circuit_breaker: CircuitBreakerConfig {
                failure_threshold,
                open_secs,
                max_open_secs,
            },
            sse_max_clients,
            rate_limit_per_sec,
            metrics_token,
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

pub fn parse_allowed_ports(raw: &str) -> Result<Vec<u16>, String> {
    let mut ports = Vec::new();
    for part in raw.split(',') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            return Err("SSRF_ALLOWED_PORTS must not contain empty entries".to_string());
        }
        let port: u16 = trimmed
            .parse()
            .map_err(|err| format!("Invalid SSRF_ALLOWED_PORTS entry '{trimmed}': {err}"))?;
        if port == 0 {
            return Err("SSRF_ALLOWED_PORTS entries must be >= 1".to_string());
        }
        if !ports.contains(&port) {
            ports.push(port);
        }
    }
    if ports.is_empty() {
        return Err("SSRF_ALLOWED_PORTS must contain at least one port".to_string());
    }
    Ok(ports)
}

pub fn parse_allow_hosts(raw: &str) -> Vec<String> {
    let mut hosts = Vec::new();
    for part in raw.split(',') {
        let normalized = part.trim().trim_end_matches('.').to_ascii_lowercase();
        if !normalized.is_empty() && !hosts.contains(&normalized) {
            hosts.push(normalized);
        }
    }
    hosts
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
        assert_eq!(parse_allowed_ports("80, 443, 80").unwrap(), vec![80, 443]);
        assert!(parse_allowed_ports("").is_err());
        assert!(parse_allowed_ports("0").is_err());
        assert!(parse_allowed_ports("80,abc").is_err());
    }

    #[test]
    fn milestone3_config_defaults_match_spec() {
        let ssrf = SsrfConfig::default();
        assert_eq!(ssrf.allowed_ports, vec![80, 443]);
        assert!(!ssrf.allow_private_targets);
        assert!(!ssrf.require_https);

        let cb = CircuitBreakerConfig::default();
        assert_eq!(cb.failure_threshold, 5);
        assert_eq!(cb.open_secs, 60);
        assert_eq!(cb.max_open_secs, 900);

        assert_eq!(DEFAULT_SSE_MAX_CLIENTS, 100);
    }
}
