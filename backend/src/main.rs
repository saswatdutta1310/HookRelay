use std::process::ExitCode;
use std::time::Duration;

use sqlx::postgres::PgPoolOptions;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;

use hookrelay::config::Config;
use hookrelay::services::auth;
use hookrelay::services::metrics;
use hookrelay::services::retry::RetryPolicy;
use hookrelay::services::worker::{WorkerConfig, run_worker};
use hookrelay::{AppState, build_app};

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("admin") {
        match run_admin_cli(&args[2..]).await {
            Ok(()) => return ExitCode::SUCCESS,
            Err(err) => {
                eprintln!("error: {err}");
                return ExitCode::FAILURE;
            }
        }
    }

    if let Err(err) = run_server().await {
        eprintln!("fatal: {err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

async fn run_admin_cli(args: &[String]) -> Result<(), Box<dyn std::error::Error>> {
    // Route logs to stderr only so stdout carries only requested admin output.
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(EnvFilter::new("warn"))
        .init();

    let Some(subcmd) = args.first().map(String::as_str) else {
        return Err(admin_usage_error());
    };

    let _ = dotenvy::dotenv();
    let database_url =
        std::env::var("DATABASE_URL").map_err(|_| "DATABASE_URL must be set for admin commands")?;
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&database_url)
        .await?;
    sqlx::migrate!("./migrations").run(&pool).await?;

    match subcmd {
        "create-tenant" => {
            let name = parse_required_flag(&args[1..], "--name")?;
            let key_name = parse_optional_flag(&args[1..], "--key-name")?
                .unwrap_or_else(|| "default".to_string());
            let provisioned = auth::create_tenant_with_key(&pool, &name, &key_name).await?;
            println!("tenant_id={}", provisioned.tenant_id);
            println!("tenant={}", provisioned.tenant_name);
            println!("prefix={}", provisioned.prefix);
            println!("api_key={}", provisioned.key);
        }
        "create-key" => {
            let tenant = parse_required_flag(&args[1..], "--tenant")?;
            let name = parse_required_flag(&args[1..], "--name")?;
            let provisioned = auth::create_key_for_tenant_name(&pool, &tenant, &name).await?;
            println!("tenant_id={}", provisioned.tenant_id);
            println!("tenant={}", provisioned.tenant_name);
            println!("api_key_id={}", provisioned.api_key_id);
            println!("prefix={}", provisioned.prefix);
            println!("api_key={}", provisioned.key);
        }
        "revoke-key" => {
            let prefix = parse_required_flag(&args[1..], "--prefix")?;
            let key_id = auth::revoke_key_by_prefix(&pool, &prefix).await?;
            println!("revoked_api_key_id={key_id}");
            println!("prefix={prefix}");
        }
        _ => return Err(admin_usage_error()),
    }

    Ok(())
}

fn admin_usage_error() -> Box<dyn std::error::Error> {
    "usage: hookrelay admin <create-tenant --name <name> [--key-name <label>] | create-key --tenant <name> --name <label> | revoke-key --prefix <prefix>>".into()
}

fn parse_optional_flag(
    args: &[String],
    flag: &str,
) -> Result<Option<String>, Box<dyn std::error::Error>> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == flag {
            let val = args
                .get(i + 1)
                .ok_or_else(|| format!("missing value for {flag}"))?;
            return Ok(Some(val.clone()));
        }
        if let Some(val) = args[i].strip_prefix(&format!("{flag}=")) {
            return Ok(Some(val.to_string()));
        }
        i += 1;
    }
    Ok(None)
}

fn parse_required_flag(args: &[String], flag: &str) -> Result<String, Box<dyn std::error::Error>> {
    parse_optional_flag(args, flag)?.ok_or_else(|| format!("missing required flag {flag}").into())
}

async fn run_server() -> Result<(), Box<dyn std::error::Error>> {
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
    if let Err(err) = metrics::refresh_db_gauges(&pool).await {
        tracing::warn!(error = %err, "initial DB gauge refresh failed");
    }

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let gauge_handle = tokio::spawn(metrics::run_db_gauge_refresher(
        pool.clone(),
        shutdown_rx.clone(),
    ));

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
            rate_limit_per_sec = config.rate_limit_per_sec,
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
    let _ = gauge_handle.await;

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
