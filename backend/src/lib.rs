pub mod config;
pub mod error;
pub mod models;
pub mod routes;
pub mod services;

use std::sync::Arc;

use axum::Router;
use axum::http::{HeaderName, Method, Request};
use metrics_exporter_prometheus::PrometheusHandle;
use reqwest::redirect::Policy;
use sqlx::PgPool;
use tower_http::LatencyUnit;
use tower_http::cors::{Any, CorsLayer};
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::trace::{DefaultOnResponse, TraceLayer};
use tracing::Level;

use crate::config::{
    CircuitBreakerConfig, Config, DEFAULT_RATE_LIMIT_PER_SEC, DEFAULT_REDIS_URL, SsrfConfig,
};
use crate::services::auth::LastUsedThrottle;
use crate::services::metrics;
use crate::services::redis::RedisBus;
use crate::services::sse::SseHub;
use crate::services::ssrf::{SsrfDnsResolver, SsrfGuard};

/// Shared application state injected into Axum handlers.
#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub http: reqwest::Client,
    pub redis: RedisBus,
    pub ssrf: Arc<SsrfGuard>,
    pub circuit_breaker: CircuitBreakerConfig,
    pub sse: SseHub,
    pub last_used_throttle: LastUsedThrottle,
    pub rate_limit_per_sec: u64,
    pub metrics_token: Option<String>,
    pub metrics: PrometheusHandle,
}

impl AppState {
    pub fn new(db: PgPool) -> Result<Self, reqwest::Error> {
        Self::with_redis_url(db, DEFAULT_REDIS_URL)
    }

    pub fn with_redis_url(db: PgPool, redis_url: &str) -> Result<Self, reqwest::Error> {
        let ssrf = Arc::new(SsrfGuard::new(SsrfConfig::default()));
        Self::with_components(
            db,
            redis_url,
            ssrf,
            CircuitBreakerConfig::default(),
            SseHub::default(),
        )
    }

    pub fn from_config(db: PgPool, config: &Config) -> Result<Self, reqwest::Error> {
        let ssrf = Arc::new(SsrfGuard::new(config.ssrf.clone()));
        Self::with_settings(
            db,
            &config.redis_url,
            ssrf,
            config.circuit_breaker,
            SseHub::new(config.sse_max_clients),
            config.rate_limit_per_sec,
            config.metrics_token.clone(),
        )
    }

    pub fn with_components(
        db: PgPool,
        redis_url: &str,
        ssrf: Arc<SsrfGuard>,
        circuit_breaker: CircuitBreakerConfig,
        sse: SseHub,
    ) -> Result<Self, reqwest::Error> {
        Self::with_settings(
            db,
            redis_url,
            ssrf,
            circuit_breaker,
            sse,
            DEFAULT_RATE_LIMIT_PER_SEC,
            None,
        )
    }

    pub fn with_settings(
        db: PgPool,
        redis_url: &str,
        ssrf: Arc<SsrfGuard>,
        circuit_breaker: CircuitBreakerConfig,
        sse: SseHub,
        rate_limit_per_sec: u64,
        metrics_token: Option<String>,
    ) -> Result<Self, reqwest::Error> {
        let http = build_http_client_with_ssrf(Arc::clone(&ssrf))?;
        let redis = RedisBus::new(redis_url);
        let metrics = metrics::init_metrics();
        Ok(Self {
            db,
            http,
            redis,
            ssrf,
            circuit_breaker,
            sse,
            last_used_throttle: LastUsedThrottle::new(),
            rate_limit_per_sec: rate_limit_per_sec.max(1),
            metrics_token,
            metrics,
        })
    }
}

/// Build the shared outbound HTTP client with rustls, redirects disabled, and SSRF DNS pinning.
pub fn build_http_client() -> Result<reqwest::Client, reqwest::Error> {
    build_http_client_with_ssrf(Arc::new(SsrfGuard::new(SsrfConfig::default())))
}

/// Build the outbound HTTP client pinned to the provided [`SsrfGuard`].
pub fn build_http_client_with_ssrf(
    ssrf: Arc<SsrfGuard>,
) -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .no_proxy()
        .dns_resolver(Arc::new(SsrfDnsResolver::new(ssrf)))
        .build()
}

/// Build the Axum router with request-id tracing, propagation, and dev CORS.
pub fn build_app(state: AppState) -> Router {
    let x_request_id = HeaderName::from_static("x-request-id");

    let trace_layer = TraceLayer::new_for_http()
        .make_span_with(|request: &Request<_>| {
            let request_id = request
                .headers()
                .get("x-request-id")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("-");
            tracing::info_span!(
                "http_request",
                method = %request.method(),
                path = %request.uri().path(),
                request_id = %request_id,
            )
        })
        .on_response(
            DefaultOnResponse::new()
                .level(Level::INFO)
                .latency_unit(LatencyUnit::Millis),
        );

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods([
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::PATCH,
            Method::DELETE,
            Method::OPTIONS,
        ])
        .allow_headers(Any)
        .expose_headers([
            HeaderName::from_static("x-request-id"),
            HeaderName::from_static("idempotent-replayed"),
            HeaderName::from_static("ratelimit-limit"),
            HeaderName::from_static("ratelimit-remaining"),
            HeaderName::from_static("retry-after"),
            HeaderName::from_static("www-authenticate"),
        ]);

    routes::router(state.clone())
        .layer(PropagateRequestIdLayer::new(x_request_id.clone()))
        .layer(trace_layer)
        .layer(SetRequestIdLayer::new(x_request_id, MakeRequestUuid))
        .layer(cors)
        .with_state(state)
}
