use std::time::{Duration, SystemTime};

use chrono::{DateTime, Utc};
use rand::RngExt as _;

/// Injectable RNG abstraction for deterministic retry backoff tests.
pub trait RetryRng: Send {
    /// Return a uniform random integer in `low..=high` (inclusive).
    fn gen_range_inclusive(&mut self, low: u64, high: u64) -> u64;
}

/// Production RNG backed by `rand::rng()`.
#[derive(Debug, Default)]
pub struct ThreadRetryRng;

impl RetryRng for ThreadRetryRng {
    fn gen_range_inclusive(&mut self, low: u64, high: u64) -> u64 {
        if low >= high {
            return low;
        }
        rand::rng().random_range(low..=high)
    }
}

/// Retry scheduling policy driven by `RETRY_SCHEDULE_SECS` and `RETRY_AFTER_CAP_SECS`.
#[derive(Debug, Clone)]
pub struct RetryPolicy {
    pub schedule_secs: Vec<u64>,
    pub retry_after_cap_secs: u64,
}

impl RetryPolicy {
    pub fn new(schedule_secs: Vec<u64>, retry_after_cap_secs: u64) -> Self {
        Self {
            schedule_secs: if schedule_secs.is_empty() {
                vec![10]
            } else {
                schedule_secs
            },
            retry_after_cap_secs: retry_after_cap_secs.max(1),
        }
    }

    /// Compute the retry delay after a failed 1-based `attempt_no`.
    ///
    /// Uses full jitter in `[1s, bound_n]` where `bound_n` is the `n`-th value of
    /// `RETRY_SCHEDULE_SECS` (clamped to the last element when `n` exceeds schedule length).
    /// If `http_status` is 429 or 503 with a valid `Retry-After` header (seconds or HTTP-date),
    /// returns `min(max(jittered, retry_after), RETRY_AFTER_CAP_SECS)`.
    pub fn compute_delay(
        &self,
        attempt_no: i32,
        http_status: Option<i32>,
        retry_after_header: Option<&str>,
        now: DateTime<Utc>,
        rng: &mut dyn RetryRng,
    ) -> Duration {
        let idx = usize::try_from(attempt_no.saturating_sub(1))
            .unwrap_or(0)
            .min(self.schedule_secs.len() - 1);
        let bound_secs = self.schedule_secs[idx].max(1);

        let low_ms = 1_000_u64;
        let high_ms = bound_secs.saturating_mul(1_000).max(low_ms);
        let jittered_ms = rng.gen_range_inclusive(low_ms, high_ms);
        let jittered = Duration::from_millis(jittered_ms);

        if matches!(http_status, Some(429 | 503))
            && let Some(raw_header) = retry_after_header
            && let Some(retry_after) = parse_retry_after(raw_header, now)
        {
            let cap = Duration::from_secs(self.retry_after_cap_secs);
            return jittered.max(retry_after).min(cap);
        }

        jittered
    }
}

/// Parse an HTTP `Retry-After` header value (delay-seconds or HTTP-date) relative to `now`.
pub fn parse_retry_after(raw: &str, now: DateTime<Utc>) -> Option<Duration> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Ok(secs) = trimmed.parse::<i64>() {
        return Some(Duration::from_secs(secs.max(0) as u64));
    }

    if let Ok(target_sys) = httpdate::parse_http_date(trimmed) {
        let now_sys = SystemTime::from(now);
        return match target_sys.duration_since(now_sys) {
            Ok(delta) => Some(delta),
            Err(_) => Some(Duration::ZERO),
        };
    }

    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{DEFAULT_RETRY_AFTER_CAP_SECS, DEFAULT_RETRY_SCHEDULE_SECS};

    struct FixedFractionRng {
        pick_max: bool,
    }

    impl RetryRng for FixedFractionRng {
        fn gen_range_inclusive(&mut self, low: u64, high: u64) -> u64 {
            if self.pick_max { high } else { low }
        }
    }

    struct MidRng;
    impl RetryRng for MidRng {
        fn gen_range_inclusive(&mut self, low: u64, high: u64) -> u64 {
            low + (high - low) / 2
        }
    }

    #[test]
    fn full_jitter_uses_1s_to_bound_n_across_schedule() {
        let policy = RetryPolicy::new(
            DEFAULT_RETRY_SCHEDULE_SECS.to_vec(),
            DEFAULT_RETRY_AFTER_CAP_SECS,
        );
        let now = Utc::now();

        let mut min_rng = FixedFractionRng { pick_max: false };
        let mut max_rng = FixedFractionRng { pick_max: true };

        for (i, &bound) in DEFAULT_RETRY_SCHEDULE_SECS.iter().enumerate() {
            let attempt_no = (i + 1) as i32;
            assert_eq!(
                policy.compute_delay(attempt_no, Some(500), None, now, &mut min_rng),
                Duration::from_secs(1)
            );
            assert_eq!(
                policy.compute_delay(attempt_no, Some(500), None, now, &mut max_rng),
                Duration::from_secs(bound)
            );
        }

        // Attempts beyond schedule length clamp to final bound.
        assert_eq!(
            policy.compute_delay(9, Some(500), None, now, &mut max_rng),
            Duration::from_secs(43_200)
        );
    }

    #[test]
    fn retry_after_seconds_and_http_date_apply_only_to_429_and_503_with_cap() {
        let policy = RetryPolicy::new(vec![10, 60], 120);
        let now = DateTime::parse_from_rfc3339("2026-12-04T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mut rng = MidRng; // attempt 1 -> 5500ms

        // 429 with numeric Retry-After=45s beats jittered 5.5s.
        let d_429 = policy.compute_delay(1, Some(429), Some("45"), now, &mut rng);
        assert_eq!(d_429, Duration::from_secs(45));

        // 503 with HTTP-date 90s in the future beats jittered 5.5s.
        let future_date =
            httpdate::fmt_http_date(SystemTime::from(now + chrono::Duration::seconds(90)));
        let d_503 = policy.compute_delay(1, Some(503), Some(&future_date), now, &mut rng);
        assert_eq!(d_503, Duration::from_secs(90));

        // 429 exceeding RETRY_AFTER_CAP_SECS is capped at 120s.
        let d_capped = policy.compute_delay(1, Some(429), Some("9999"), now, &mut rng);
        assert_eq!(d_capped, Duration::from_secs(120));

        // 500 ignores Retry-After and uses jittered delay.
        let d_500 = policy.compute_delay(1, Some(500), Some("90"), now, &mut rng);
        assert_eq!(d_500, Duration::from_millis(5500));

        // Past HTTP-date falls back to jittered delay.
        let past_date =
            httpdate::fmt_http_date(SystemTime::from(now - chrono::Duration::seconds(30)));
        let d_past = policy.compute_delay(1, Some(429), Some(&past_date), now, &mut rng);
        assert_eq!(d_past, Duration::from_millis(5500));
    }
}
