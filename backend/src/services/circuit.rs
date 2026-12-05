use chrono::{DateTime, Utc};
use sqlx::{FromRow, Postgres, Transaction};
use uuid::Uuid;

use crate::config::CircuitBreakerConfig;
use crate::models::EndpointCircuit;
use crate::services::delivery::ErrorClass;

/// Compute open window duration in seconds, doubling per re-open up to `max_open_secs`.
///
/// `current_open_count` is `0` on the initial `closed -> open` transition (yielding `open_secs`),
/// `1` on the first `half_open -> open` re-open (yielding `open_secs * 2`), and so on.
pub fn compute_open_duration_secs(cfg: CircuitBreakerConfig, current_open_count: i32) -> i64 {
    let base = cfg.open_secs.max(1);
    let max_secs = cfg.max_open_secs.max(base);
    let exp = u32::try_from(current_open_count.max(0))
        .unwrap_or(0)
        .min(30);
    let multiplier = 1_u64.checked_shl(exp).unwrap_or(u64::MAX);
    let secs = base.saturating_mul(multiplier).min(max_secs);
    i64::try_from(secs).unwrap_or(i64::MAX)
}

#[derive(Debug, FromRow)]
struct CircuitRow {
    circuit_state: String,
    consecutive_failures: i32,
    circuit_open_until: Option<DateTime<Utc>>,
    circuit_open_count: i32,
}

#[derive(Debug, FromRow)]
struct UpdatedCircuitRow {
    circuit_state: String,
    consecutive_failures: i32,
    circuit_open_until: Option<DateTime<Utc>>,
}

/// Atomically apply an attempt outcome to the endpoint's durable circuit breaker state.
///
/// Returns `Some(EndpointCircuit)` when the circuit state or failure counter changed.
pub async fn apply_attempt_outcome_tx(
    tx: &mut Transaction<'_, Postgres>,
    endpoint_id: Uuid,
    is_probe: bool,
    error_class: ErrorClass,
    cfg: CircuitBreakerConfig,
) -> Result<Option<EndpointCircuit>, sqlx::Error> {
    let current = sqlx::query_as::<_, CircuitRow>(
        "SELECT circuit_state, consecutive_failures, circuit_open_until, circuit_open_count \
         FROM endpoints \
         WHERE id = $1 \
         FOR UPDATE",
    )
    .bind(endpoint_id)
    .fetch_optional(&mut **tx)
    .await?;

    let Some(current) = current else {
        return Ok(None);
    };

    if error_class == ErrorClass::Blocked {
        // Blocked attempts never count toward circuit breaker thresholds.
        // If a half-open probe happened to hit a blocked target (e.g. DNS rebinding),
        // release the probe lock so the endpoint does not get wedged in half_open.
        if is_probe && current.circuit_state == "half_open" {
            let updated = sqlx::query_as::<_, UpdatedCircuitRow>(
                "UPDATE endpoints \
                 SET circuit_probe_in_flight = false \
                 WHERE id = $1 \
                 RETURNING circuit_state, consecutive_failures, circuit_open_until",
            )
            .bind(endpoint_id)
            .fetch_one(&mut **tx)
            .await?;

            return Ok(Some(EndpointCircuit {
                state: updated.circuit_state,
                consecutive_failures: updated.consecutive_failures,
                open_until: updated.circuit_open_until,
            }));
        }
        return Ok(None);
    }

    if error_class == ErrorClass::None {
        let was_non_closed = current.circuit_state != "closed"
            || current.consecutive_failures != 0
            || current.circuit_open_count != 0
            || current.circuit_open_until.is_some();

        let updated = sqlx::query_as::<_, UpdatedCircuitRow>(
            "UPDATE endpoints \
             SET circuit_state = 'closed', \
                 status = CASE WHEN status = 'disabled' THEN 'disabled' ELSE 'active' END, \
                 consecutive_failures = 0, \
                 circuit_opened_at = NULL, \
                 circuit_open_until = NULL, \
                 circuit_probe_in_flight = false, \
                 circuit_open_count = 0 \
             WHERE id = $1 \
             RETURNING circuit_state, consecutive_failures, circuit_open_until",
        )
        .bind(endpoint_id)
        .fetch_one(&mut **tx)
        .await?;

        if was_non_closed {
            if current.circuit_state != "closed" {
                tracing::info!(
                    endpoint_id = %endpoint_id,
                    from_state = %current.circuit_state,
                    to_state = "closed",
                    "circuit breaker closed after successful delivery"
                );
            }
            return Ok(Some(EndpointCircuit {
                state: updated.circuit_state,
                consecutive_failures: updated.consecutive_failures,
                open_until: updated.circuit_open_until,
            }));
        }
        return Ok(None);
    }

    // Attempt failed (non-None, non-Blocked).
    if current.circuit_state == "half_open" || is_probe {
        let open_secs = compute_open_duration_secs(cfg, current.circuit_open_count);
        let updated = sqlx::query_as::<_, UpdatedCircuitRow>(
            "UPDATE endpoints \
             SET circuit_state = 'open', \
                 status = CASE WHEN status = 'disabled' THEN 'disabled' ELSE 'paused' END, \
                 consecutive_failures = consecutive_failures + 1, \
                 circuit_opened_at = now(), \
                 circuit_open_until = now() + ($2::bigint * interval '1 second'), \
                 circuit_probe_in_flight = false, \
                 circuit_open_count = circuit_open_count + 1 \
             WHERE id = $1 \
             RETURNING circuit_state, consecutive_failures, circuit_open_until",
        )
        .bind(endpoint_id)
        .bind(open_secs)
        .fetch_one(&mut **tx)
        .await?;

        tracing::warn!(
            endpoint_id = %endpoint_id,
            open_secs,
            open_count = current.circuit_open_count + 1,
            "half-open probe failed; circuit breaker re-opened"
        );

        return Ok(Some(EndpointCircuit {
            state: updated.circuit_state,
            consecutive_failures: updated.consecutive_failures,
            open_until: updated.circuit_open_until,
        }));
    }

    if current.circuit_state == "closed" {
        let next_failures = current.consecutive_failures + 1;
        let threshold = cfg.failure_threshold.max(1);
        if next_failures >= threshold {
            let open_secs = compute_open_duration_secs(cfg, 0);
            let updated = sqlx::query_as::<_, UpdatedCircuitRow>(
                "UPDATE endpoints \
                 SET circuit_state = 'open', \
                     status = CASE WHEN status = 'disabled' THEN 'disabled' ELSE 'paused' END, \
                     consecutive_failures = $2, \
                     circuit_opened_at = now(), \
                     circuit_open_until = now() + ($3::bigint * interval '1 second'), \
                     circuit_probe_in_flight = false, \
                     circuit_open_count = 1 \
                 WHERE id = $1 \
                 RETURNING circuit_state, consecutive_failures, circuit_open_until",
            )
            .bind(endpoint_id)
            .bind(next_failures)
            .bind(open_secs)
            .fetch_one(&mut **tx)
            .await?;

            tracing::warn!(
                endpoint_id = %endpoint_id,
                consecutive_failures = next_failures,
                open_secs,
                "circuit breaker opened after consecutive failures"
            );

            return Ok(Some(EndpointCircuit {
                state: updated.circuit_state,
                consecutive_failures: updated.consecutive_failures,
                open_until: updated.circuit_open_until,
            }));
        }

        let updated = sqlx::query_as::<_, UpdatedCircuitRow>(
            "UPDATE endpoints \
             SET consecutive_failures = $2 \
             WHERE id = $1 \
             RETURNING circuit_state, consecutive_failures, circuit_open_until",
        )
        .bind(endpoint_id)
        .bind(next_failures)
        .fetch_one(&mut **tx)
        .await?;

        return Ok(Some(EndpointCircuit {
            state: updated.circuit_state,
            consecutive_failures: updated.consecutive_failures,
            open_until: updated.circuit_open_until,
        }));
    }

    // Endpoint was already open (e.g. an older concurrent in-flight attempt completed after opening).
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_duration_doubles_up_to_max_open_secs() {
        let cfg = CircuitBreakerConfig {
            failure_threshold: 5,
            open_secs: 60,
            max_open_secs: 900,
        };
        assert_eq!(compute_open_duration_secs(cfg, 0), 60);
        assert_eq!(compute_open_duration_secs(cfg, 1), 120);
        assert_eq!(compute_open_duration_secs(cfg, 2), 240);
        assert_eq!(compute_open_duration_secs(cfg, 3), 480);
        assert_eq!(compute_open_duration_secs(cfg, 4), 900);
        assert_eq!(compute_open_duration_secs(cfg, 20), 900);
        assert_eq!(compute_open_duration_secs(cfg, 100), 900);
    }
}
