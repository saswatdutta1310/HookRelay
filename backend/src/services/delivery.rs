use std::error::Error as StdError;
use std::fmt;
use std::io;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::config::SsrfConfig;
use crate::services::signing::sign_webhook_header;
use crate::services::ssrf::{SsrfGuard, find_ssrf_blocked_error};

pub const MAX_RESPONSE_SNIPPET_BYTES: usize = 2048;

/// Error classification values defined by the HookRelay contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ErrorClass {
    #[serde(rename = "none")]
    None,
    #[serde(rename = "dns")]
    Dns,
    #[serde(rename = "connect")]
    Connect,
    #[serde(rename = "tls")]
    Tls,
    #[serde(rename = "timeout")]
    Timeout,
    #[serde(rename = "http_4xx")]
    Http4xx,
    #[serde(rename = "http_5xx")]
    Http5xx,
    #[serde(rename = "blocked")]
    Blocked,
    #[serde(rename = "other")]
    Other,
}

impl ErrorClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Dns => "dns",
            Self::Connect => "connect",
            Self::Tls => "tls",
            Self::Timeout => "timeout",
            Self::Http4xx => "http_4xx",
            Self::Http5xx => "http_5xx",
            Self::Blocked => "blocked",
            Self::Other => "other",
        }
    }
}

impl fmt::Display for ErrorClass {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Parameters required to perform a single outbound webhook delivery attempt.
#[derive(Debug, Clone)]
pub struct DeliveryTarget<'a> {
    pub url: &'a str,
    pub timeout_ms: i32,
    pub event_id: Uuid,
    pub event_type: &'a str,
    pub event_created_at: DateTime<Utc>,
    pub data: &'a Value,
    pub delivery_id: Uuid,
    pub attempt_no: i32,
    pub signing_secrets: &'a [String],
}

/// Outcome of a single `deliver_to_endpoint()` HTTP attempt (no DB state).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryAttemptOutcome {
    pub started_at: DateTime<Utc>,
    pub http_status: Option<i32>,
    pub duration_ms: i32,
    pub error_class: ErrorClass,
    pub error_detail: Option<String>,
    pub response_snippet: Option<String>,
    pub retry_after: Option<String>,
}

impl DeliveryAttemptOutcome {
    pub const fn is_success(&self) -> bool {
        matches!(self.error_class, ErrorClass::None)
    }
}

#[derive(Serialize)]
struct WebhookEnvelope<'a> {
    #[serde(rename = "type")]
    event_type: &'a str,
    timestamp: String,
    data: &'a Value,
}

/// Execute a single outbound webhook POST without any database access.
///
/// Uses a permissive loopback-capable SSRF guard; production workers should call
/// [`deliver_to_endpoint_with_ssrf`] with the configured [`SsrfGuard`].
pub async fn deliver_to_endpoint(
    client: &reqwest::Client,
    target: &DeliveryTarget<'_>,
) -> DeliveryAttemptOutcome {
    let local_guard = SsrfGuard::new(SsrfConfig {
        allow_private_targets: true,
        ..SsrfConfig::default()
    });
    deliver_to_endpoint_with_ssrf(client, &local_guard, target).await
}

/// Execute a single outbound webhook POST with SSRF enforcement and Standard Webhooks signing.
pub async fn deliver_to_endpoint_with_ssrf(
    client: &reqwest::Client,
    ssrf: &SsrfGuard,
    target: &DeliveryTarget<'_>,
) -> DeliveryAttemptOutcome {
    let started_at = Utc::now();
    let timer = Instant::now();

    if let Err(blocked) = ssrf.check_url_pre_connect(target.url) {
        return DeliveryAttemptOutcome {
            started_at,
            http_status: None,
            duration_ms: elapsed_ms(timer),
            error_class: ErrorClass::Blocked,
            error_detail: Some(truncate_utf8(&blocked.reason, MAX_RESPONSE_SNIPPET_BYTES)),
            response_snippet: None,
            retry_after: None,
        };
    }

    let timeout_ms = u64::try_from(target.timeout_ms.max(1)).unwrap_or(1);
    let timeout = Duration::from_millis(timeout_ms);
    let envelope = WebhookEnvelope {
        event_type: target.event_type,
        timestamp: target.event_created_at.to_rfc3339(),
        data: target.data,
    };

    let raw_body = match serde_json::to_vec(&envelope) {
        Ok(bytes) => bytes,
        Err(err) => {
            return DeliveryAttemptOutcome {
                started_at,
                http_status: None,
                duration_ms: elapsed_ms(timer),
                error_class: ErrorClass::Other,
                error_detail: Some(format!("Failed to serialize webhook body: {err}")),
                response_snippet: None,
                retry_after: None,
            };
        }
    };

    let user_agent = concat!("HookRelay/", env!("CARGO_PKG_VERSION"));
    let webhook_id = format!("evt_{}", target.event_id);
    let webhook_ts_num = started_at.timestamp();
    let webhook_timestamp = webhook_ts_num.to_string();
    let delivery_id = target.delivery_id.to_string();
    let attempt_header = target.attempt_no.to_string();

    let signature_header = if target.signing_secrets.is_empty() {
        None
    } else {
        match sign_webhook_header(
            target.signing_secrets,
            &webhook_id,
            webhook_ts_num,
            &raw_body,
        ) {
            Ok(sig) => Some(sig),
            Err(err) => {
                return DeliveryAttemptOutcome {
                    started_at,
                    http_status: None,
                    duration_ms: elapsed_ms(timer),
                    error_class: ErrorClass::Other,
                    error_detail: Some(format!("Failed to sign webhook payload: {err}")),
                    response_snippet: None,
                    retry_after: None,
                };
            }
        }
    };

    let send_future = async {
        let mut req = client
            .post(target.url)
            .timeout(timeout)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(reqwest::header::USER_AGENT, user_agent)
            .header("webhook-id", webhook_id)
            .header("webhook-timestamp", webhook_timestamp)
            .header("hookrelay-delivery-id", delivery_id)
            .header("hookrelay-attempt", attempt_header)
            .body(raw_body);

        if let Some(sig) = signature_header {
            req = req.header("webhook-signature", sig);
        }

        let response = req.send().await?;

        let status = response.status();
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let snippet = read_bounded_snippet(response, MAX_RESPONSE_SNIPPET_BYTES).await?;
        Ok::<_, reqwest::Error>((status, retry_after, snippet))
    };

    match tokio::time::timeout(timeout, send_future).await {
        Ok(Ok((status, retry_after, snippet))) => {
            let status_code = i32::from(status.as_u16());
            let error_class = classify_http_status(status);
            DeliveryAttemptOutcome {
                started_at,
                http_status: Some(status_code),
                duration_ms: elapsed_ms(timer),
                error_class,
                error_detail: None,
                response_snippet: snippet,
                retry_after,
            }
        }
        Ok(Err(err)) => {
            if let Some(blocked) = find_ssrf_blocked_error(&err) {
                return DeliveryAttemptOutcome {
                    started_at,
                    http_status: None,
                    duration_ms: elapsed_ms(timer),
                    error_class: ErrorClass::Blocked,
                    error_detail: Some(truncate_utf8(&blocked.reason, MAX_RESPONSE_SNIPPET_BYTES)),
                    response_snippet: None,
                    retry_after: None,
                };
            }
            let error_class = classify_reqwest_error(&err);
            DeliveryAttemptOutcome {
                started_at,
                http_status: None,
                duration_ms: elapsed_ms(timer),
                error_class,
                error_detail: None,
                response_snippet: Some(truncate_utf8(
                    &sanitize_transport_error(&err),
                    MAX_RESPONSE_SNIPPET_BYTES,
                )),
                retry_after: None,
            }
        }
        Err(_) => DeliveryAttemptOutcome {
            started_at,
            http_status: None,
            duration_ms: elapsed_ms(timer),
            error_class: ErrorClass::Timeout,
            error_detail: None,
            response_snippet: Some(format!(
                "Request timed out after {} ms",
                target.timeout_ms.max(1)
            )),
            retry_after: None,
        },
    }
}

fn elapsed_ms(timer: Instant) -> i32 {
    i32::try_from(timer.elapsed().as_millis()).unwrap_or(i32::MAX)
}

async fn read_bounded_snippet(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Option<String>, reqwest::Error> {
    let mut buf = Vec::with_capacity(max_bytes.min(512));
    while buf.len() < max_bytes {
        let Some(chunk) = response.chunk().await? else {
            break;
        };
        let remaining = max_bytes - buf.len();
        let take = chunk.len().min(remaining);
        buf.extend_from_slice(&chunk[..take]);
        if chunk.len() > remaining {
            break;
        }
    }

    if buf.is_empty() {
        return Ok(None);
    }

    let lossy = String::from_utf8_lossy(&buf);
    let truncated = truncate_utf8(&lossy, max_bytes);
    if truncated.is_empty() {
        Ok(None)
    } else {
        Ok(Some(truncated))
    }
}

/// Truncate `text` to at most `max_bytes` bytes on a valid UTF-8 character boundary.
pub fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = 0;
    for (idx, ch) in text.char_indices() {
        let next = idx + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    text[..end].to_string()
}

/// Classify an HTTP status code per the Milestone 1 spec.
pub const fn classify_http_status(status: reqwest::StatusCode) -> ErrorClass {
    match status.as_u16() {
        200..=299 => ErrorClass::None,
        400..=499 => ErrorClass::Http4xx,
        500..=599 => ErrorClass::Http5xx,
        _ => ErrorClass::Other,
    }
}

/// Classify a transport/request `reqwest::Error` into `timeout | dns | tls | connect | other`.
pub fn classify_reqwest_error(err: &reqwest::Error) -> ErrorClass {
    if err.is_timeout() || chain_has_timeout(err) {
        return ErrorClass::Timeout;
    }
    if chain_has_dns_error(err) {
        return ErrorClass::Dns;
    }
    if chain_has_tls_error(err) {
        return ErrorClass::Tls;
    }
    if err.is_connect() || chain_has_connect_error(err) {
        return ErrorClass::Connect;
    }
    ErrorClass::Other
}

fn chain_has_timeout(err: &(dyn StdError + 'static)) -> bool {
    iter_error_chain(err).into_iter().any(|cause| {
        if let Some(io_err) = cause.downcast_ref::<io::Error>()
            && io_err.kind() == io::ErrorKind::TimedOut
        {
            return true;
        }
        let msg = cause.to_string().to_ascii_lowercase();
        msg.contains("timed out") || msg.contains("timeout")
    })
}

fn chain_has_dns_error(err: &(dyn StdError + 'static)) -> bool {
    iter_error_chain(err).into_iter().any(|cause| {
        let msg = cause.to_string().to_ascii_lowercase();
        msg.contains("dns error")
            || msg.contains("failed to lookup address information")
            || msg.contains("name or service not known")
            || msg.contains("nodename nor servname")
            || msg.contains("temporary failure in name resolution")
            || msg.contains("no such host")
            || msg.contains("resolve")
    })
}

fn chain_has_tls_error(err: &(dyn StdError + 'static)) -> bool {
    iter_error_chain(err).into_iter().any(|cause| {
        let msg = cause.to_string().to_ascii_lowercase();
        msg.contains("tls")
            || msg.contains("ssl")
            || msg.contains("certificate")
            || msg.contains("handshake")
            || msg.contains("rustls")
            || msg.contains("webpki")
            || msg.contains("invalid peer")
            || msg.contains("corrupt message")
    })
}

fn chain_has_connect_error(err: &(dyn StdError + 'static)) -> bool {
    iter_error_chain(err).into_iter().any(|cause| {
        if let Some(io_err) = cause.downcast_ref::<io::Error>() {
            return matches!(
                io_err.kind(),
                io::ErrorKind::ConnectionRefused
                    | io::ErrorKind::ConnectionReset
                    | io::ErrorKind::ConnectionAborted
                    | io::ErrorKind::NotConnected
                    | io::ErrorKind::NetworkUnreachable
                    | io::ErrorKind::HostUnreachable
                    | io::ErrorKind::AddrNotAvailable
            );
        }
        let msg = cause.to_string().to_ascii_lowercase();
        msg.contains("connection refused")
            || msg.contains("tcp connect error")
            || msg.contains("error trying to connect")
    })
}

fn iter_error_chain<'a>(err: &'a (dyn StdError + 'static)) -> Vec<&'a (dyn StdError + 'static)> {
    let mut chain = Vec::new();
    let mut current: Option<&'a (dyn StdError + 'static)> = Some(err);
    while let Some(cause) = current {
        chain.push(cause);
        current = cause.source();
    }
    chain
}

fn sanitize_transport_error(err: &reqwest::Error) -> String {
    let parts: Vec<String> = iter_error_chain(err)
        .into_iter()
        .map(ToString::to_string)
        .collect();
    if parts.is_empty() {
        "Delivery request failed".to_string()
    } else {
        parts.join(": ")
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::Router;
    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;
    use serde_json::json;
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;
    use tokio::sync::Mutex;

    use super::*;
    use crate::build_http_client;

    type CapturedRequest = (HashMap<String, String>, Value);
    type CapturedRawRequest = (HashMap<String, String>, Vec<u8>);

    #[derive(Clone, Default)]
    struct MockState {
        captured: Arc<Mutex<Option<CapturedRequest>>>,
        captured_all_raw: Arc<Mutex<Vec<CapturedRawRequest>>>,
        redirect_target_hits: Arc<AtomicUsize>,
    }

    async fn spawn_mock_receiver() -> (String, MockState, tokio::task::JoinHandle<()>) {
        let state = MockState::default();
        let app =
            Router::new()
                .route(
                    "/ok",
                    post(
                        |State(st): State<MockState>,
                         headers: HeaderMap,
                         body: axum::body::Bytes| async move {
                            let header_map: HashMap<String, String> = headers
                                .iter()
                                .filter_map(|(k, v)| {
                                    v.to_str()
                                        .ok()
                                        .map(|s| (k.as_str().to_ascii_lowercase(), s.to_string()))
                                })
                                .collect();
                            let raw_bytes = body.to_vec();
                            let parsed: Value =
                                serde_json::from_slice(&raw_bytes).expect("valid json");
                            *st.captured.lock().await = Some((header_map.clone(), parsed));
                            st.captured_all_raw
                                .lock()
                                .await
                                .push((header_map, raw_bytes));
                            (StatusCode::OK, "received")
                        },
                    ),
                )
                .route(
                    "/err500",
                    post(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "upstream boom") }),
                )
                .route(
                    "/err404",
                    post(|| async { (StatusCode::NOT_FOUND, "missing hook") }),
                )
                .route(
                    "/slow",
                    post(|| async {
                        tokio::time::sleep(Duration::from_millis(500)).await;
                        (StatusCode::OK, "too late")
                    }),
                )
                .route(
                    "/redirect",
                    post(|| async {
                        (
                            StatusCode::FOUND,
                            [("location", "/redirect-target")],
                            "redirecting",
                        )
                    }),
                )
                .route(
                    "/redirect-target",
                    post(|State(st): State<MockState>| async move {
                        st.redirect_target_hits.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::OK, "followed")
                    })
                    .get(|State(st): State<MockState>| async move {
                        st.redirect_target_hits.fetch_add(1, Ordering::SeqCst);
                        (StatusCode::OK, "followed")
                    }),
                )
                .route(
                    "/large",
                    post(|| async { (StatusCode::OK, "A".repeat(8192)) }),
                )
                .with_state(state.clone());

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind mock receiver");
        let addr = listener.local_addr().expect("local addr");
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve mock");
        });
        (format!("http://{addr}"), state, handle)
    }

    fn make_target<'a>(
        url: &'a str,
        timeout_ms: i32,
        event_id: Uuid,
        event_created_at: DateTime<Utc>,
        data: &'a Value,
        delivery_id: Uuid,
    ) -> DeliveryTarget<'a> {
        DeliveryTarget {
            url,
            timeout_ms,
            event_id,
            event_type: "order.created",
            event_created_at,
            data,
            delivery_id,
            attempt_no: 1,
            signing_secrets: &[],
        }
    }

    #[tokio::test]
    async fn deliver_success_sends_exact_envelope_and_headers() {
        let (base, state, server) = spawn_mock_receiver().await;
        let client = build_http_client().expect("client");
        let event_id = Uuid::new_v4();
        let delivery_id = Uuid::new_v4();
        let event_created_at = Utc::now();
        let data = json!({"order_id": "123", "amount": 42});
        let url = format!("{base}/ok");
        let target = make_target(&url, 5_000, event_id, event_created_at, &data, delivery_id);

        let outcome = deliver_to_endpoint(&client, &target).await;
        assert!(outcome.is_success());
        assert_eq!(outcome.http_status, Some(200));
        assert_eq!(outcome.error_class, ErrorClass::None);
        assert_eq!(outcome.response_snippet.as_deref(), Some("received"));

        let (headers, body) = state
            .captured
            .lock()
            .await
            .clone()
            .expect("captured request");

        assert_eq!(
            headers.get("content-type").map(String::as_str),
            Some("application/json")
        );
        assert_eq!(
            headers.get("user-agent").map(String::as_str),
            Some(concat!("HookRelay/", env!("CARGO_PKG_VERSION")))
        );
        assert_eq!(
            headers.get("webhook-id").map(String::as_str),
            Some(format!("evt_{event_id}").as_str())
        );
        let ts_hdr: i64 = headers
            .get("webhook-timestamp")
            .expect("webhook-timestamp")
            .parse()
            .expect("unix secs");
        assert!(ts_hdr > 0);
        assert_eq!(
            headers.get("hookrelay-delivery-id").map(String::as_str),
            Some(delivery_id.to_string().as_str())
        );
        assert_eq!(
            headers.get("hookrelay-attempt").map(String::as_str),
            Some("1")
        );

        assert_eq!(body["type"], "order.created");
        assert_eq!(body["data"], data);
        let body_ts = body["timestamp"].as_str().expect("timestamp");
        DateTime::parse_from_rfc3339(body_ts).expect("valid RFC3339");

        server.abort();
    }

    #[tokio::test]
    async fn deliver_signs_exact_bytes_with_active_secrets_and_fresh_attempt_timestamps() {
        use base64::Engine as _;
        use base64::engine::general_purpose::STANDARD;

        use crate::services::signing::{
            DEFAULT_SIGNATURE_TOLERANCE_SECS, SigningError, WHSEC_PREFIX, verify_webhook_signature,
        };

        let (base, state, server) = spawn_mock_receiver().await;
        let client = build_http_client().expect("client");
        let event_id = Uuid::new_v4();
        let delivery_id = Uuid::new_v4();
        let event_created_at = Utc::now();
        let data = json!({"order_id": "123", "amount": 42});
        let url = format!("{base}/ok");
        let secret_new = format!("{WHSEC_PREFIX}{}", STANDARD.encode([0x11u8; 32]));
        let secret_old = format!("{WHSEC_PREFIX}{}", STANDARD.encode([0x22u8; 32]));
        let secrets = [secret_new.clone(), secret_old.clone()];

        let target_1 = DeliveryTarget {
            url: &url,
            timeout_ms: 5_000,
            event_id,
            event_type: "order.created",
            event_created_at,
            data: &data,
            delivery_id,
            attempt_no: 1,
            signing_secrets: &secrets,
        };
        let o1 = deliver_to_endpoint(&client, &target_1).await;
        assert!(o1.is_success());

        // Wait across a 1-second boundary so the second attempt gets a strictly newer webhook-timestamp.
        tokio::time::sleep(Duration::from_millis(1_100)).await;

        let target_2 = DeliveryTarget {
            attempt_no: 2,
            ..target_1
        };
        let o2 = deliver_to_endpoint(&client, &target_2).await;
        assert!(o2.is_success());

        let captured = state.captured_all_raw.lock().await.clone();
        assert_eq!(captured.len(), 2);

        let (hdr1, raw1) = &captured[0];
        let (hdr2, raw2) = &captured[1];

        // Stable webhook-id across attempts; fresh timestamp & signature per attempt.
        assert_eq!(hdr1["webhook-id"], format!("evt_{event_id}"));
        assert_eq!(hdr1["webhook-id"], hdr2["webhook-id"]);
        let ts1: i64 = hdr1["webhook-timestamp"].parse().unwrap();
        let ts2: i64 = hdr2["webhook-timestamp"].parse().unwrap();
        assert!(ts2 > ts1, "expected ts2 ({ts2}) > ts1 ({ts1})");
        assert_ne!(hdr1["webhook-signature"], hdr2["webhook-signature"]);
        assert_eq!(raw1, raw2);

        let now = Utc::now().timestamp();
        for (hdr, raw) in [(hdr1, raw1), (hdr2, raw2)] {
            verify_webhook_signature(
                &secret_new,
                &hdr["webhook-id"],
                &hdr["webhook-timestamp"],
                raw,
                &hdr["webhook-signature"],
                now,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            )
            .expect("new secret verifies exact wire bytes");
            verify_webhook_signature(
                &secret_old,
                &hdr["webhook-id"],
                &hdr["webhook-timestamp"],
                raw,
                &hdr["webhook-signature"],
                now,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            )
            .expect("old secret verifies exact wire bytes");
        }

        // Tampering with a single byte of the wire body must fail verification.
        let mut tampered = raw1.clone();
        tampered.push(b' ');
        assert_eq!(
            verify_webhook_signature(
                &secret_new,
                &hdr1["webhook-id"],
                &hdr1["webhook-timestamp"],
                &tampered,
                &hdr1["webhook-signature"],
                now,
                DEFAULT_SIGNATURE_TOLERANCE_SECS,
            ),
            Err(SigningError::SignatureMismatch)
        );

        server.abort();
    }

    #[tokio::test]
    async fn deliver_classifies_http_500_and_404() {
        let (base, _state, server) = spawn_mock_receiver().await;
        let client = build_http_client().expect("client");
        let data = json!({"ok": true});

        let url_500 = format!("{base}/err500");
        let t500 = make_target(
            &url_500,
            5_000,
            Uuid::new_v4(),
            Utc::now(),
            &data,
            Uuid::new_v4(),
        );
        let o500 = deliver_to_endpoint(&client, &t500).await;
        assert!(!o500.is_success());
        assert_eq!(o500.http_status, Some(500));
        assert_eq!(o500.error_class, ErrorClass::Http5xx);
        assert_eq!(o500.response_snippet.as_deref(), Some("upstream boom"));

        let url_404 = format!("{base}/err404");
        let t404 = make_target(
            &url_404,
            5_000,
            Uuid::new_v4(),
            Utc::now(),
            &data,
            Uuid::new_v4(),
        );
        let o404 = deliver_to_endpoint(&client, &t404).await;
        assert!(!o404.is_success());
        assert_eq!(o404.http_status, Some(404));
        assert_eq!(o404.error_class, ErrorClass::Http4xx);
        assert_eq!(o404.response_snippet.as_deref(), Some("missing hook"));

        server.abort();
    }

    #[tokio::test]
    async fn deliver_classifies_timeout_when_slow() {
        let (base, _state, server) = spawn_mock_receiver().await;
        let client = build_http_client().expect("client");
        let data = json!({});
        let url = format!("{base}/slow");
        let target = make_target(&url, 80, Uuid::new_v4(), Utc::now(), &data, Uuid::new_v4());

        let outcome = deliver_to_endpoint(&client, &target).await;
        assert!(!outcome.is_success());
        assert_eq!(outcome.http_status, None);
        assert_eq!(outcome.error_class, ErrorClass::Timeout);
        assert!(outcome.duration_ms >= 70);

        server.abort();
    }

    #[tokio::test]
    async fn deliver_classifies_connection_refused() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind temp port");
        let closed_addr = listener.local_addr().expect("addr");
        drop(listener);

        let client = build_http_client().expect("client");
        let data = json!({});
        let url = format!("http://{closed_addr}/hook");
        let target = make_target(
            &url,
            2_000,
            Uuid::new_v4(),
            Utc::now(),
            &data,
            Uuid::new_v4(),
        );

        let outcome = deliver_to_endpoint(&client, &target).await;
        assert!(!outcome.is_success());
        assert_eq!(outcome.http_status, None);
        assert_eq!(outcome.error_class, ErrorClass::Connect);
    }

    #[tokio::test]
    async fn deliver_does_not_follow_redirects() {
        let (base, state, server) = spawn_mock_receiver().await;
        let client = build_http_client().expect("client");
        let data = json!({});
        let url = format!("{base}/redirect");
        let target = make_target(
            &url,
            2_000,
            Uuid::new_v4(),
            Utc::now(),
            &data,
            Uuid::new_v4(),
        );

        let outcome = deliver_to_endpoint(&client, &target).await;
        assert!(!outcome.is_success());
        assert_eq!(outcome.http_status, Some(302));
        assert_eq!(outcome.error_class, ErrorClass::Other);
        assert_eq!(state.redirect_target_hits.load(Ordering::SeqCst), 0);

        server.abort();
    }

    #[tokio::test]
    async fn deliver_truncates_response_body_at_2kb() {
        let (base, _state, server) = spawn_mock_receiver().await;
        let client = build_http_client().expect("client");
        let data = json!({});
        let url = format!("{base}/large");
        let target = make_target(
            &url,
            2_000,
            Uuid::new_v4(),
            Utc::now(),
            &data,
            Uuid::new_v4(),
        );

        let outcome = deliver_to_endpoint(&client, &target).await;
        assert!(outcome.is_success());
        assert_eq!(outcome.http_status, Some(200));
        let snippet = outcome.response_snippet.expect("snippet");
        assert_eq!(snippet.len(), MAX_RESPONSE_SNIPPET_BYTES);
        assert!(snippet.bytes().all(|b| b == b'A'));

        server.abort();
    }

    #[tokio::test]
    async fn deliver_classifies_tls_handshake_failure() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind fake tls");
        let addr = listener.local_addr().expect("addr");
        let fake_tls = tokio::spawn(async move {
            if let Ok((mut sock, _)) = listener.accept().await {
                let _ = sock.write_all(b"HTTP/1.1 200 OK\r\n\r\n").await;
                let _ = sock.shutdown().await;
            }
        });

        let client = build_http_client().expect("client");
        let data = json!({});
        let url = format!("https://{addr}/hook");
        let target = make_target(
            &url,
            2_000,
            Uuid::new_v4(),
            Utc::now(),
            &data,
            Uuid::new_v4(),
        );

        let outcome = deliver_to_endpoint(&client, &target).await;
        assert!(!outcome.is_success());
        assert_eq!(outcome.http_status, None);
        assert_eq!(outcome.error_class, ErrorClass::Tls);

        fake_tls.abort();
    }

    #[test]
    fn truncate_utf8_respects_char_boundaries() {
        // '€' is 3 bytes in UTF-8
        let s = "€".repeat(700); // 2100 bytes
        let out = truncate_utf8(&s, MAX_RESPONSE_SNIPPET_BYTES);
        assert!(out.len() <= MAX_RESPONSE_SNIPPET_BYTES);
        assert_eq!(out.len(), 2046);
    }

    #[test]
    fn error_class_strings_match_spec() {
        assert_eq!(ErrorClass::None.as_str(), "none");
        assert_eq!(ErrorClass::Dns.as_str(), "dns");
        assert_eq!(ErrorClass::Connect.as_str(), "connect");
        assert_eq!(ErrorClass::Tls.as_str(), "tls");
        assert_eq!(ErrorClass::Timeout.as_str(), "timeout");
        assert_eq!(ErrorClass::Http4xx.as_str(), "http_4xx");
        assert_eq!(ErrorClass::Http5xx.as_str(), "http_5xx");
        assert_eq!(ErrorClass::Blocked.as_str(), "blocked");
        assert_eq!(ErrorClass::Other.as_str(), "other");
    }

    #[tokio::test]
    async fn deliver_with_ssrf_blocks_ip_literals_even_with_allow_private_targets_for_metadata() {
        use crate::build_http_client_with_ssrf;

        let strict_guard = Arc::new(SsrfGuard::new(SsrfConfig::default()));
        let strict_client = build_http_client_with_ssrf(Arc::clone(&strict_guard)).expect("client");
        let data = json!({});

        for blocked_url in [
            "http://127.0.0.1/hook",
            "http://169.254.169.254/latest/meta-data",
            "http://[::1]/hook",
            "http://[::ffff:127.0.0.1]/hook",
        ] {
            let target = make_target(
                blocked_url,
                2_000,
                Uuid::new_v4(),
                Utc::now(),
                &data,
                Uuid::new_v4(),
            );
            let outcome =
                deliver_to_endpoint_with_ssrf(&strict_client, &strict_guard, &target).await;
            assert_eq!(outcome.error_class, ErrorClass::Blocked, "{blocked_url}");
            assert!(outcome.error_detail.is_some(), "{blocked_url}");
            assert_eq!(outcome.http_status, None);
        }

        let dev_guard = Arc::new(SsrfGuard::new(SsrfConfig {
            allow_private_targets: true,
            ..SsrfConfig::default()
        }));
        let dev_client = build_http_client_with_ssrf(Arc::clone(&dev_guard)).expect("client");

        for still_blocked_url in [
            "http://169.254.169.254/latest/meta-data",
            "http://169.254.10.20/hook",
            "http://[fe80::1]/hook",
            "http://[fd00:ec2::254]/latest",
        ] {
            let target = make_target(
                still_blocked_url,
                2_000,
                Uuid::new_v4(),
                Utc::now(),
                &data,
                Uuid::new_v4(),
            );
            let outcome = deliver_to_endpoint_with_ssrf(&dev_client, &dev_guard, &target).await;
            assert_eq!(
                outcome.error_class,
                ErrorClass::Blocked,
                "{still_blocked_url}"
            );
            assert!(outcome.error_detail.is_some(), "{still_blocked_url}");
        }
    }
}
