use std::time::Duration;

use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;

use hookrelay::config::Config;
use hookrelay::services::retry::RetryPolicy;
use hookrelay::services::worker::{WorkerConfig, run_worker};
use hookrelay::{AppState, build_app};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = Config::from_env()?;

    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(&config.rust_log));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    tracing::info!("connecting to PostgreSQL");
    let pool = PgPoolOptions::new()
        .max_connections(20)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&config.database_url)
        .await?;

    tracing::info!("running database migrations");
    sqlx::migrate!("./migrations").run(&pool).await?;

    let state = AppState::from_config(pool.clone(), &config)?;
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let worker_handle = if config.worker_enabled {
        let retry_policy = RetryPolicy::new(
            config.retry_schedule_secs.clone(),
            config.retry_after_cap_secs,
        );
        let worker_cfg = WorkerConfig::new(
            config.worker_concurrency,
            Duration::from_millis(config.worker_poll_ms),
            config.lease_secs,
            retry_policy,
        )
        .with_ssrf(state.ssrf.clone())
        .with_circuit_breaker(config.circuit_breaker)
        .with_sse(state.sse.clone());
        tracing::info!(
            concurrency = config.worker_concurrency,
            poll_ms = config.worker_poll_ms,
            lease_secs = config.lease_secs,
            allow_private_targets = config.ssrf.allow_private_targets,
            cb_failure_threshold = config.circuit_breaker.failure_threshold,
            cb_open_secs = config.circuit_breaker.open_secs,
            cb_max_open_secs = config.circuit_breaker.max_open_secs,
            "starting background delivery worker"
        );
        Some(tokio::spawn(run_worker(
            pool,
            state.http.clone(),
            state.redis.clone(),
            worker_cfg,
            shutdown_rx,
        )))
    } else {
        tracing::info!("background delivery worker disabled (WORKER_ENABLED=false)");
        None
    };

    let app = build_app(state);
    let listener = TcpListener::bind(config.bind_addr).await?;
    tracing::info!(bind_addr = %config.bind_addr, "HookRelay backend listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            let _ = shutdown_tx.send(true);
        })
        .await?;

    if let Some(handle) = worker_handle
        && let Err(err) = handle.await
    {
        tracing::warn!(error = %err, "worker task join error during shutdown");
    }

    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut sig) = signal(SignalKind::terminate()) {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }

    tracing::info!("shutdown signal received");
}
