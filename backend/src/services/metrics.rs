use std::sync::OnceLock;
use std::time::Duration;

use metrics::{counter, gauge, histogram};
use metrics_exporter_prometheus::{Matcher, PrometheusBuilder, PrometheusHandle};
use sqlx::{FromRow, PgPool};
use tokio::sync::watch;

use crate::services::delivery::ErrorClass;

const DELIVERY_STATES: [&str; 6] = [
    "pending",
    "delivering",
    "retrying",
    "succeeded",
    "dead",
    "blocked",
];

const ATTEMPT_OUTCOMES: [&str; 9] = [
    "success", "http_4xx", "http_5xx", "timeout", "connect", "dns", "tls", "blocked", "other",
];

static PROMETHEUS_HANDLE: OnceLock<PrometheusHandle> = OnceLock::new();

/// Initialize the global Prometheus metrics recorder once per process and return its render handle.
pub fn init_metrics() -> PrometheusHandle {
    let handle = PROMETHEUS_HANDLE
        .get_or_init(|| {
            PrometheusBuilder::new()
                .set_buckets_for_metric(
                    Matcher::Prefix("hookrelay_".to_string()),
                    &[
                        0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0,
                    ],
                )
                .expect("valid Prometheus histogram buckets")
                .install_recorder()
                .expect("install Prometheus recorder")
        })
        .clone();

    seed_metric_names();
    handle
}

fn seed_metric_names() {
    for state in DELIVERY_STATES {
        gauge!("hookrelay_deliveries", "state" => state).set(0.0);
    }
    for outcome in ATTEMPT_OUTCOMES {
        let _ = counter!("hookrelay_delivery_attempts_total", "outcome" => outcome);
    }
    let _ = counter!("hookrelay_rate_limited_total");
    let _ = counter!("hookrelay_redis_errors_total");
    gauge!("hookrelay_oldest_pending_age_seconds").set(0.0);
    gauge!("hookrelay_circuits_open").set(0.0);
    gauge!("hookrelay_worker_in_flight").set(0.0);
    gauge!("hookrelay_sse_clients").set(0.0);
    let _ = counter!(
        "hookrelay_http_requests_total",
        "route" => "/healthz",
        "method" => "GET",
        "status" => "200"
    );
    let _ = histogram!(
        "hookrelay_http_request_duration_seconds",
        "route" => "/healthz",
        "method" => "GET"
    );
    let _ = histogram!("hookrelay_delivery_attempt_duration_seconds");
}

pub fn record_http_request(route: String, method: String, status: u16, duration_secs: f64) {
    let status_str = status.to_string();
    counter!(
        "hookrelay_http_requests_total",
        "route" => route.clone(),
        "method" => method.clone(),
        "status" => status_str
    )
    .increment(1);
    histogram!(
        "hookrelay_http_request_duration_seconds",
        "route" => route,
        "method" => method
    )
    .record(duration_secs);
}

pub fn record_delivery_attempt(error_class: ErrorClass, duration_secs: f64) {
    let outcome = match error_class {
        ErrorClass::None => "success",
        ErrorClass::Http4xx => "http_4xx",
        ErrorClass::Http5xx => "http_5xx",
        ErrorClass::Timeout => "timeout",
        ErrorClass::Connect => "connect",
        ErrorClass::Dns => "dns",
        ErrorClass::Tls => "tls",
        ErrorClass::Blocked => "blocked",
        ErrorClass::Other => "other",
    };
    counter!("hookrelay_delivery_attempts_total", "outcome" => outcome).increment(1);
    histogram!("hookrelay_delivery_attempt_duration_seconds").record(duration_secs);
}

pub fn record_rate_limited() {
    counter!("hookrelay_rate_limited_total").increment(1);
}

pub fn record_redis_error() {
    counter!("hookrelay_redis_errors_total").increment(1);
}

pub fn set_sse_clients(count: usize) {
    gauge!("hookrelay_sse_clients").set(count as f64);
}

pub fn set_worker_in_flight(count: usize) {
    gauge!("hookrelay_worker_in_flight").set(count as f64);
}

#[derive(Debug, FromRow)]
struct DbGaugeSnapshot {
    pending: i64,
    delivering: i64,
    retrying: i64,
    succeeded: i64,
    dead: i64,
    blocked: i64,
    oldest_pending_age_secs: i64,
    circuits_open: i64,
}

/// Refresh database-backed gauges (`hookrelay_deliveries`, `hookrelay_oldest_pending_age_seconds`,
/// `hookrelay_circuits_open`).
pub async fn refresh_db_gauges(pool: &PgPool) -> Result<(), sqlx::Error> {
    let snap = sqlx::query_as::<_, DbGaugeSnapshot>(
        "SELECT \
             COUNT(*) FILTER (WHERE state = 'pending') AS pending, \
             COUNT(*) FILTER (WHERE state = 'delivering') AS delivering, \
             COUNT(*) FILTER (WHERE state = 'retrying') AS retrying, \
             COUNT(*) FILTER (WHERE state = 'succeeded') AS succeeded, \
             COUNT(*) FILTER (WHERE state = 'dead') AS dead, \
             COUNT(*) FILTER (WHERE state = 'blocked') AS blocked, \
             COALESCE(( \
                 SELECT GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(created_at)))))::bigint \
                 FROM deliveries \
                 WHERE state = 'pending' \
             ), 0) AS oldest_pending_age_secs, \
             (SELECT COUNT(*) FROM endpoints WHERE circuit_state = 'open') AS circuits_open \
         FROM deliveries",
    )
    .fetch_one(pool)
    .await?;

    gauge!("hookrelay_deliveries", "state" => "pending").set(snap.pending as f64);
    gauge!("hookrelay_deliveries", "state" => "delivering").set(snap.delivering as f64);
    gauge!("hookrelay_deliveries", "state" => "retrying").set(snap.retrying as f64);
    gauge!("hookrelay_deliveries", "state" => "succeeded").set(snap.succeeded as f64);
    gauge!("hookrelay_deliveries", "state" => "dead").set(snap.dead as f64);
    gauge!("hookrelay_deliveries", "state" => "blocked").set(snap.blocked as f64);
    gauge!("hookrelay_oldest_pending_age_seconds").set(snap.oldest_pending_age_secs as f64);
    gauge!("hookrelay_circuits_open").set(snap.circuits_open as f64);

    Ok(())
}

/// Spawn a 5-second background loop refreshing database-backed Prometheus gauges.
pub async fn run_db_gauge_refresher(pool: PgPool, shutdown: watch::Receiver<bool>) {
    run_db_gauge_refresher_with_interval(pool, Duration::from_secs(5), shutdown).await;
}

/// Background loop refreshing database-backed Prometheus gauges on the provided `interval`.
pub async fn run_db_gauge_refresher_with_interval(
    pool: PgPool,
    interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = ticker.tick() => {
                if let Err(err) = refresh_db_gauges(&pool).await {
                    tracing::warn!(error = %err, "failed to refresh Prometheus DB gauges");
                }
            }
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    return;
                }
            }
        }
    }
}
