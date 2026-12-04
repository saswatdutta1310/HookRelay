pub mod config;
pub mod error;
pub mod models;
pub mod routes;
pub mod services;

use axum::Router;
use axum::http::{HeaderName, Method, Request};
use reqwest::redirect::Policy;
use sqlx::PgPool;
use tower_http::LatencyUnit;
use tower_http::cors::{Any, CorsLayer};
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::trace::{DefaultOnResponse, TraceLayer};
use tracing::Level;

use crate::config::DEFAULT_REDIS_URL;
use crate::services::redis::RedisBus;

/// Shared application state injected into Axum handlers.
#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub http: reqwest::Client,
    pub redis: RedisBus,
}

impl AppState {
    pub fn new(db: PgPool) -> Result<Self, reqwest::Error> {
        Self::with_redis_url(db, DEFAULT_REDIS_URL)
    }

    pub fn with_redis_url(db: PgPool, redis_url: &str) -> Result<Self, reqwest::Error> {
        let http = build_http_client()?;
        let redis = RedisBus::new(redis_url);
        Ok(Self { db, http, redis })
    }
}

/// Build the shared outbound HTTP client with rustls and redirects disabled.
pub fn build_http_client() -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder().redirect(Policy::none()).build()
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
        ]);

    routes::router()
        .layer(PropagateRequestIdLayer::new(x_request_id.clone()))
        .layer(trace_layer)
        .layer(SetRequestIdLayer::new(x_request_id, MakeRequestUuid))
        .layer(cors)
        .with_state(state)
}
