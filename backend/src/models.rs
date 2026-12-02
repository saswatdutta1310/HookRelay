use serde::Serialize;

/// Response payload for `GET /healthz`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HealthResponse {
    pub status: &'static str,
}
