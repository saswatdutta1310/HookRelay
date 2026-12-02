use std::env;
use std::net::SocketAddr;

/// Runtime configuration loaded from environment variables.
#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub bind_addr: SocketAddr,
    pub rust_log: String,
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

        Ok(Self {
            database_url,
            bind_addr,
            rust_log,
        })
    }
}
