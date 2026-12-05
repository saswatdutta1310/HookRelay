use std::num::IntErrorKind;
use std::time::{Duration, SystemTime};

use chrono::{DateTime, TimeDelta, Utc};
use rand::RngExt as _;

use crate::services::delivery::ErrorClass;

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

/// Pure inputs describing a completed delivery attempt for retry evaluation.
#[derive(Debug, Clone, Copy)]
pub struct RetryInput<'a> {
    pub error_class: ErrorClass,
    pub http_status: Option<i32>,
    pub retry_after_header: Option<&'a str>,
    pub attempt_no: i32,
    pub max_attempts: i32,
    pub now: DateTime<Utc>,
}

/// Decision produced after evaluating a single delivery attempt outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RetryDecision {
    /// Delivery succeeded (`ErrorClass::None` / HTTP 2xx).
    Succeeded,
    /// Delivery was blocked by SSRF egress policy and must terminate as `blocked`.
    Blocked,
    /// Delivery failed and attempts remain; retry after `delay` at `next_retry_at`.
    Retry {
        delay: Duration,
        next_retry_at: DateTime<Utc>,
    },
    /// Delivery failed and `attempt_no >= max_attempts`; transition to `dead`.
    Exhausted,
}

/// Return whether a failed delivery `ErrorClass` is eligible for retry.
///
/// All non-`None`, non-`Blocked` error classes (`dns`, `connect`, `tls`, `timeout`,
/// `http_4xx`, `http_5xx`, `other`) are retried until `max_attempts` is exhausted.
pub const fn is_retryable_failure(error_class: ErrorClass) -> bool {
    !matches!(error_class, ErrorClass::None | ErrorClass::Blocked)
}

/// Retry scheduling policy driven by `RETRY_SCHEDULE_SECS` and `RETRY_AFTER_CAP_SECS`.
#[derive(Debug, Clone)]
pub struct RetryPolicy {
    pub schedule_secs: Vec<u64>,
    pub retry_after_cap_secs: u64,
}

impl RetryPolicy {
    pub fn new(schedule_secs: Vec<u64>, retry_after_cap_secs: u64) -> Self {
        let normalized = if schedule_secs.is_empty() {
            vec![10]
        } else {
            schedule_secs.into_iter().map(|s| s.max(1)).collect()
        };
        Self {
            schedule_secs: normalized,
            retry_after_cap_secs: retry_after_cap_secs.max(1),
        }
    }

    /// Look up the backoff upper bound (in seconds) for a 1-based `attempt_no`.
    ///
    /// Clamps `attempt_no <= 1` to the first schedule entry and attempts beyond
    /// the schedule length to the final entry, always returning at least `1`.
    pub fn schedule_bound_secs(&self, attempt_no: i32) -> u64 {
        if self.schedule_secs.is_empty() {
            return 10;
        }
        let idx = usize::try_from(attempt_no.saturating_sub(1))
            .unwrap_or(0)
            .min(self.schedule_secs.len() - 1);
        self.schedule_secs[idx].max(1)
    }

    /// Look up the backoff upper bound as a [`Duration`] for a 1-based `attempt_no`.
    pub fn schedule_bound(&self, attempt_no: i32) -> Duration {
        Duration::from_secs(self.schedule_bound_secs(attempt_no))
    }

    /// Compute the full-jitter backoff delay in `[1s, bound_n]` using `rng`.
    pub fn compute_jittered_delay(&self, attempt_no: i32, rng: &mut dyn RetryRng) -> Duration {
        let bound_secs = self.schedule_bound_secs(attempt_no);
        let low_ms = 1_000_u64;
        let high_ms = bound_secs.saturating_mul(1_000).max(low_ms);
        let jittered_ms = rng
            .gen_range_inclusive(low_ms, high_ms)
            .clamp(low_ms, high_ms);
        Duration::from_millis(jittered_ms)
    }

    /// Parse a `Retry-After` header relative to `now` and clamp to `retry_after_cap_secs`.
    pub fn parse_retry_after_capped(&self, raw: &str, now: DateTime<Utc>) -> Option<Duration> {
        let cap = Duration::from_secs(self.retry_after_cap_secs.max(1));
        parse_retry_after(raw, now).map(|d| d.min(cap))
    }

    /// Compute the retry delay after a failed 1-based `attempt_no`.
    ///
    /// Uses full jitter in `[1s, bound_n]` where `bound_n` is the `n`-th value of
    /// `RETRY_SCHEDULE_SECS` (clamped to the last element when `n` exceeds schedule length).
    /// If `http_status` is 429 or 503 with a valid `Retry-After` header (seconds or HTTP-date),
    /// returns `min(max(jittered, retry_after), RETRY_AFTER_CAP_SECS)` (never less than `1s`).
    pub fn compute_delay(
        &self,
        attempt_no: i32,
        http_status: Option<i32>,
        retry_after_header: Option<&str>,
        now: DateTime<Utc>,
        rng: &mut dyn RetryRng,
    ) -> Duration {
        let jittered = self.compute_jittered_delay(attempt_no, rng);

        if matches!(http_status, Some(429 | 503))
            && let Some(raw_header) = retry_after_header
            && let Some(retry_after) = parse_retry_after(raw_header, now)
        {
            let cap = Duration::from_secs(self.retry_after_cap_secs.max(1));
            return jittered
                .max(retry_after)
                .min(cap)
                .max(Duration::from_secs(1));
        }

        jittered
    }

    /// Decide whether an attempt outcome succeeded, was blocked, should retry, or exhausted `max_attempts`.
    pub fn decide(&self, input: RetryInput<'_>, rng: &mut dyn RetryRng) -> RetryDecision {
        if matches!(input.error_class, ErrorClass::None) {
            return RetryDecision::Succeeded;
        }
        if matches!(input.error_class, ErrorClass::Blocked) {
            return RetryDecision::Blocked;
        }
        if input.attempt_no >= input.max_attempts {
            return RetryDecision::Exhausted;
        }

        let delay = self.compute_delay(
            input.attempt_no,
            input.http_status,
            input.retry_after_header,
            input.now,
            rng,
        );
        let delta = TimeDelta::from_std(delay).unwrap_or(TimeDelta::MAX);
        let next_retry_at = input
            .now
            .checked_add_signed(delta)
            .unwrap_or(DateTime::<Utc>::MAX_UTC);
        RetryDecision::Retry {
            delay,
            next_retry_at,
        }
    }
}

/// Parse an HTTP `Retry-After` header value (RFC 9110 `delay-seconds` or `HTTP-date`)
/// relative to `now`.
pub fn parse_retry_after(raw: &str, now: DateTime<Utc>) -> Option<Duration> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let secs = match trimmed.parse::<u64>() {
            Ok(v) => v,
            Err(err) if *err.kind() == IntErrorKind::PosOverflow => u64::MAX,
            Err(_) => return None,
        };
        return Some(Duration::from_secs(secs));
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

    #[test]
    fn schedule_lookup_covers_every_step_and_clamps_boundaries() {
        let policy = RetryPolicy::new(
            DEFAULT_RETRY_SCHEDULE_SECS.to_vec(),
            DEFAULT_RETRY_AFTER_CAP_SECS,
        );
        let expected = [10, 60, 300, 1800, 7200, 21600, 43200];
        for (idx, secs) in expected.iter().enumerate() {
            let attempt = (idx + 1) as i32;
            assert_eq!(policy.schedule_bound_secs(attempt), *secs);
            assert_eq!(policy.schedule_bound(attempt), Duration::from_secs(*secs));
        }

        // Clamps <= 1 to first step and > len to last step.
        assert_eq!(policy.schedule_bound_secs(0), 10);
        assert_eq!(policy.schedule_bound_secs(-5), 10);
        assert_eq!(policy.schedule_bound_secs(8), 43_200);
        assert_eq!(policy.schedule_bound_secs(100), 43_200);

        // Zero or empty schedules normalize to at least 1s.
        let zero_policy = RetryPolicy::new(vec![0, 5], 10);
        assert_eq!(zero_policy.schedule_bound_secs(1), 1);
        assert_eq!(zero_policy.schedule_bound_secs(2), 5);
        let empty_policy = RetryPolicy::new(vec![], 10);
        assert!(empty_policy.schedule_bound_secs(1) >= 1);
    }

    #[test]
    fn parse_retry_after_handles_seconds_http_date_cap_and_invalid_inputs() {
        let policy = RetryPolicy::new(vec![10], 120);
        let now = DateTime::parse_from_rfc3339("2026-12-04T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);

        assert_eq!(parse_retry_after("45", now), Some(Duration::from_secs(45)));
        assert_eq!(
            parse_retry_after("  0  ", now),
            Some(Duration::from_secs(0))
        );
        assert_eq!(
            parse_retry_after("999999999999999999999999999", now),
            Some(Duration::from_secs(u64::MAX))
        );
        assert_eq!(
            policy.parse_retry_after_capped("999999999999999999999999999", now),
            Some(Duration::from_secs(120))
        );

        let future_date =
            httpdate::fmt_http_date(SystemTime::from(now + chrono::Duration::seconds(90)));
        assert_eq!(
            parse_retry_after(&future_date, now),
            Some(Duration::from_secs(90))
        );
        assert_eq!(
            policy.parse_retry_after_capped(&future_date, now),
            Some(Duration::from_secs(90))
        );

        let far_future_date =
            httpdate::fmt_http_date(SystemTime::from(now + chrono::Duration::seconds(500)));
        assert_eq!(
            policy.parse_retry_after_capped(&far_future_date, now),
            Some(Duration::from_secs(120))
        );

        let past_date =
            httpdate::fmt_http_date(SystemTime::from(now - chrono::Duration::seconds(10)));
        assert_eq!(parse_retry_after(&past_date, now), Some(Duration::ZERO));

        for invalid in ["", "   ", "-5", "+5", "1.5", "not-a-date"] {
            assert_eq!(parse_retry_after(invalid, now), None, "input={invalid}");
            assert_eq!(
                policy.parse_retry_after_capped(invalid, now),
                None,
                "input={invalid}"
            );
        }
    }

    #[test]
    fn retry_after_precedence_with_zero_and_small_values_preserves_jitter() {
        let policy = RetryPolicy::new(vec![20], 120);
        let now = DateTime::parse_from_rfc3339("2026-12-04T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mut rng = MidRng; // jittered = 10_500ms

        // Retry-After shorter than jittered does not shrink below jittered.
        assert_eq!(
            policy.compute_delay(1, Some(429), Some("3"), now, &mut rng),
            Duration::from_millis(10_500)
        );
        assert_eq!(
            policy.compute_delay(1, Some(503), Some("0"), now, &mut rng),
            Duration::from_millis(10_500)
        );
        // Malformed Retry-After falls back to jittered.
        assert_eq!(
            policy.compute_delay(1, Some(429), Some("bogus"), now, &mut rng),
            Duration::from_millis(10_500)
        );
        // Huge Retry-After gets capped at retry_after_cap_secs.
        assert_eq!(
            policy.compute_delay(
                1,
                Some(503),
                Some("999999999999999999999999999"),
                now,
                &mut rng
            ),
            Duration::from_secs(120)
        );
    }

    #[test]
    fn retryability_decision_and_exhaustion() {
        use crate::services::delivery::ErrorClass;

        let policy = RetryPolicy::new(
            DEFAULT_RETRY_SCHEDULE_SECS.to_vec(),
            DEFAULT_RETRY_AFTER_CAP_SECS,
        );
        let now = DateTime::parse_from_rfc3339("2026-12-04T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let mut rng = FixedFractionRng { pick_max: false };

        assert!(!is_retryable_failure(ErrorClass::None));
        for err_class in [
            ErrorClass::Dns,
            ErrorClass::Connect,
            ErrorClass::Tls,
            ErrorClass::Timeout,
            ErrorClass::Http4xx,
            ErrorClass::Http5xx,
            ErrorClass::Other,
        ] {
            assert!(is_retryable_failure(err_class));
            // Attempt 1 of 8 -> Retry with >= 1s delay.
            let decision = policy.decide(
                RetryInput {
                    error_class: err_class,
                    http_status: Some(503),
                    retry_after_header: None,
                    attempt_no: 1,
                    max_attempts: 8,
                    now,
                },
                &mut rng,
            );
            assert_eq!(
                decision,
                RetryDecision::Retry {
                    delay: Duration::from_secs(1),
                    next_retry_at: now + chrono::Duration::seconds(1),
                }
            );
            // Attempt 8 of 8 -> Exhausted.
            assert_eq!(
                policy.decide(
                    RetryInput {
                        error_class: err_class,
                        http_status: Some(503),
                        retry_after_header: None,
                        attempt_no: 8,
                        max_attempts: 8,
                        now,
                    },
                    &mut rng,
                ),
                RetryDecision::Exhausted
            );
            // Attempt > max_attempts -> Exhausted.
            assert_eq!(
                policy.decide(
                    RetryInput {
                        error_class: err_class,
                        http_status: Some(503),
                        retry_after_header: None,
                        attempt_no: 9,
                        max_attempts: 8,
                        now,
                    },
                    &mut rng,
                ),
                RetryDecision::Exhausted
            );
        }

        // Single-attempt delivery exhausts on attempt 1 failure.
        assert_eq!(
            policy.decide(
                RetryInput {
                    error_class: ErrorClass::Http5xx,
                    http_status: Some(500),
                    retry_after_header: None,
                    attempt_no: 1,
                    max_attempts: 1,
                    now,
                },
                &mut rng,
            ),
            RetryDecision::Exhausted
        );

        // Success always wins, even on the final attempt.
        assert_eq!(
            policy.decide(
                RetryInput {
                    error_class: ErrorClass::None,
                    http_status: Some(200),
                    retry_after_header: None,
                    attempt_no: 8,
                    max_attempts: 8,
                    now,
                },
                &mut rng,
            ),
            RetryDecision::Succeeded
        );
    }

    struct SplitMix64(u64);

    impl SplitMix64 {
        fn next_u64(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ (z >> 31)
        }

        fn gen_range(&mut self, low: u64, high: u64) -> u64 {
            if low >= high {
                return low;
            }
            let span = high - low;
            if span == u64::MAX {
                return self.next_u64();
            }
            low + (self.next_u64() % (span + 1))
        }
    }

    impl RetryRng for SplitMix64 {
        fn gen_range_inclusive(&mut self, low: u64, high: u64) -> u64 {
            self.gen_range(low, high)
        }
    }

    struct AdversarialRng(u64);

    impl RetryRng for AdversarialRng {
        fn gen_range_inclusive(&mut self, _low: u64, _high: u64) -> u64 {
            let v = self.0;
            self.0 = self.0.wrapping_add(1);
            if v.is_multiple_of(2) { 0 } else { u64::MAX }
        }
    }

    #[test]
    fn property_jitter_delay_always_within_1s_and_schedule_bound() {
        let mut prng = SplitMix64(0x5eed_c201);
        let mut adversarial = AdversarialRng(0);

        for case in 0..2000 {
            let sched_len = (prng.next_u64() % 10) as usize;
            let schedule: Vec<u64> = (0..sched_len)
                .map(|_| match prng.next_u64() % 6 {
                    0 => 0,
                    1 => 1,
                    2 => prng.gen_range(1, 60),
                    3 => prng.gen_range(60, 43_200),
                    4 => 1_000_000,
                    _ => u64::MAX / 2,
                })
                .collect();
            let cap = prng.gen_range(0, 100_000);
            let policy = RetryPolicy::new(schedule, cap);
            let attempt_no = (prng.gen_range(0, 20) as i32) - 3;
            let bound = policy.schedule_bound(attempt_no);

            let delay_prng = policy.compute_jittered_delay(attempt_no, &mut prng);
            assert!(
                delay_prng >= Duration::from_secs(1) && delay_prng <= bound,
                "case={case} attempt={attempt_no} delay={delay_prng:?} bound={bound:?}"
            );

            let delay_adv = policy.compute_jittered_delay(attempt_no, &mut adversarial);
            assert!(
                delay_adv >= Duration::from_secs(1) && delay_adv <= bound,
                "case={case} attempt={attempt_no} adv_delay={delay_adv:?} bound={bound:?}"
            );
        }
    }

    #[test]
    fn property_compute_delay_and_decide_respect_bounds_and_exhaustion() {
        use crate::services::delivery::ErrorClass;

        let mut prng = SplitMix64(0x5eed_c202);
        let base_now = DateTime::parse_from_rfc3339("2026-12-04T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let statuses = [
            None,
            Some(200),
            Some(400),
            Some(422),
            Some(429),
            Some(500),
            Some(503),
        ];
        let classes = [
            ErrorClass::None,
            ErrorClass::Dns,
            ErrorClass::Connect,
            ErrorClass::Tls,
            ErrorClass::Timeout,
            ErrorClass::Http4xx,
            ErrorClass::Http5xx,
            ErrorClass::Other,
        ];

        for case in 0..2000 {
            let sched_len = prng.gen_range(1, 8) as usize;
            let schedule: Vec<u64> = (0..sched_len).map(|_| prng.gen_range(1, 86_400)).collect();
            let cap_secs = prng.gen_range(1, 50_000);
            let policy = RetryPolicy::new(schedule, cap_secs);
            let attempt_no = prng.gen_range(1, 16) as i32;
            let max_attempts = prng.gen_range(1, 16) as i32;
            let status = statuses[(prng.next_u64() as usize) % statuses.len()];
            let err_class = classes[(prng.next_u64() as usize) % classes.len()];

            let header_owned: Option<String> = match prng.next_u64() % 6 {
                0 => None,
                1 => Some(prng.gen_range(0, 200_000).to_string()),
                2 => Some(httpdate::fmt_http_date(SystemTime::from(
                    base_now + chrono::Duration::seconds(prng.gen_range(0, 200_000) as i64),
                ))),
                3 => Some(httpdate::fmt_http_date(SystemTime::from(
                    base_now - chrono::Duration::seconds(prng.gen_range(1, 5_000) as i64),
                ))),
                4 => Some("99999999999999999999999999".to_string()),
                _ => Some("invalid-header".to_string()),
            };
            let header = header_owned.as_deref();

            let bound = policy.schedule_bound(attempt_no);
            let cap = Duration::from_secs(cap_secs.max(1));
            let delay = policy.compute_delay(attempt_no, status, header, base_now, &mut prng);
            assert!(
                delay >= Duration::from_secs(1),
                "case={case} delay={delay:?} < 1s"
            );

            let retry_after_applies = matches!(status, Some(429 | 503))
                && header
                    .and_then(|h| parse_retry_after(h, base_now))
                    .is_some();
            if retry_after_applies {
                assert!(
                    delay <= cap,
                    "case={case} retry-after delay={delay:?} > cap={cap:?}"
                );
            } else {
                assert!(
                    delay <= bound,
                    "case={case} jittered delay={delay:?} > bound={bound:?}"
                );
            }

            let decision = policy.decide(
                RetryInput {
                    error_class: err_class,
                    http_status: status,
                    retry_after_header: header,
                    attempt_no,
                    max_attempts,
                    now: base_now,
                },
                &mut prng,
            );
            if matches!(err_class, ErrorClass::None) {
                assert_eq!(decision, RetryDecision::Succeeded);
            } else if attempt_no >= max_attempts {
                assert_eq!(decision, RetryDecision::Exhausted);
            } else {
                match decision {
                    RetryDecision::Retry {
                        delay: d,
                        next_retry_at,
                    } => {
                        assert!(d >= Duration::from_secs(1));
                        if retry_after_applies {
                            assert!(d <= cap);
                        } else {
                            assert!(d <= bound);
                        }
                        assert!(next_retry_at >= base_now + chrono::Duration::seconds(1));
                    }
                    other => panic!("case={case} expected Retry, got {other:?}"),
                }
            }
        }
    }
}
