use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use serde::Serialize;
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::config::DEFAULT_SSE_MAX_CLIENTS;
use crate::error::AppError;
use crate::models::{AttemptResponse, DeliveryResponse, EndpointCircuit, EventResponse};
use crate::services::metrics;

pub const DEFAULT_SSE_CHANNEL_CAPACITY: usize = 256;

/// Internal broadcast payload published by routes and workers.
#[derive(Debug, Clone)]
pub struct SseBroadcastItem {
    pub tenant_id: Uuid,
    pub event_name: &'static str,
    pub data_json: String,
    pub endpoint_ids: Vec<Uuid>,
}

impl SseBroadcastItem {
    pub fn matches_filter(&self, tenant_id: Uuid, filter_endpoint_id: Option<Uuid>) -> bool {
        if self.tenant_id != tenant_id {
            return false;
        }
        match filter_endpoint_id {
            None => true,
            Some(ep) => self.endpoint_ids.contains(&ep),
        }
    }
}

/// Active SSE client subscription guard that decrements `active_clients` on drop.
pub struct SseClientGuard {
    pub rx: broadcast::Receiver<SseBroadcastItem>,
    active_clients: Arc<AtomicUsize>,
}

impl Drop for SseClientGuard {
    fn drop(&mut self) {
        let prev = self.active_clients.fetch_sub(1, Ordering::SeqCst);
        metrics::set_sse_clients(prev.saturating_sub(1));
    }
}

/// In-process broadcast hub backing `GET /v1/stream`.
#[derive(Clone)]
pub struct SseHub {
    tx: broadcast::Sender<SseBroadcastItem>,
    active_clients: Arc<AtomicUsize>,
    max_clients: usize,
}

impl Default for SseHub {
    fn default() -> Self {
        Self::new(DEFAULT_SSE_MAX_CLIENTS)
    }
}

impl SseHub {
    pub fn new(max_clients: usize) -> Self {
        Self::with_capacity(max_clients, DEFAULT_SSE_CHANNEL_CAPACITY)
    }

    pub fn with_capacity(max_clients: usize, channel_capacity: usize) -> Self {
        let (tx, _) = broadcast::channel(channel_capacity.max(1));
        Self {
            tx,
            active_clients: Arc::new(AtomicUsize::new(0)),
            max_clients: max_clients.max(1),
        }
    }

    pub fn active_clients(&self) -> usize {
        self.active_clients.load(Ordering::SeqCst)
    }

    pub fn max_clients(&self) -> usize {
        self.max_clients
    }

    pub fn try_subscribe(&self) -> Result<SseClientGuard, AppError> {
        let max = self.max_clients;
        let acquired = self
            .active_clients
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |curr| {
                if curr < max { Some(curr + 1) } else { None }
            });
        let Ok(prev) = acquired else {
            return Err(AppError::service_unavailable(format!(
                "Maximum SSE client limit ({max}) reached"
            )));
        };
        metrics::set_sse_clients(prev + 1);
        Ok(SseClientGuard {
            rx: self.tx.subscribe(),
            active_clients: Arc::clone(&self.active_clients),
        })
    }

    fn publish<T: Serialize>(
        &self,
        tenant_id: Uuid,
        event_name: &'static str,
        payload: &T,
        endpoint_ids: Vec<Uuid>,
    ) {
        if let Ok(data_json) = serde_json::to_string(payload) {
            let _ = self.tx.send(SseBroadcastItem {
                tenant_id,
                event_name,
                data_json,
                endpoint_ids,
            });
        }
    }

    pub fn publish_delivery_updated(&self, tenant_id: Uuid, delivery: &DeliveryResponse) {
        #[derive(Serialize)]
        struct Payload<'a> {
            delivery: &'a DeliveryResponse,
        }
        self.publish(
            tenant_id,
            "delivery.updated",
            &Payload { delivery },
            vec![delivery.endpoint_id],
        );
    }

    pub fn publish_attempt_created(
        &self,
        tenant_id: Uuid,
        endpoint_id: Uuid,
        delivery_id: Uuid,
        attempt: &AttemptResponse,
    ) {
        #[derive(Serialize)]
        struct Payload<'a> {
            delivery_id: Uuid,
            attempt: &'a AttemptResponse,
        }
        self.publish(
            tenant_id,
            "attempt.created",
            &Payload {
                delivery_id,
                attempt,
            },
            vec![endpoint_id],
        );
    }

    pub fn publish_endpoint_circuit(
        &self,
        tenant_id: Uuid,
        endpoint_id: Uuid,
        circuit: &EndpointCircuit,
    ) {
        #[derive(Serialize)]
        struct Payload<'a> {
            endpoint_id: Uuid,
            circuit: &'a EndpointCircuit,
        }
        self.publish(
            tenant_id,
            "endpoint.circuit",
            &Payload {
                endpoint_id,
                circuit,
            },
            vec![endpoint_id],
        );
    }

    pub fn publish_event_created(
        &self,
        tenant_id: Uuid,
        event: &EventResponse,
        matched_endpoint_ids: Vec<Uuid>,
    ) {
        #[derive(Serialize)]
        struct Payload<'a> {
            event: &'a EventResponse,
        }
        self.publish(
            tenant_id,
            "event.created",
            &Payload { event },
            matched_endpoint_ids,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;

    #[test]
    fn max_clients_enforced_and_released_on_drop() {
        let hub = SseHub::with_capacity(2, 16);
        let g1 = hub.try_subscribe().expect("client 1");
        let _g2 = hub.try_subscribe().expect("client 2");
        assert_eq!(hub.active_clients(), 2);
        assert!(hub.try_subscribe().is_err());

        drop(g1);
        assert_eq!(hub.active_clients(), 1);
        let _g3 = hub.try_subscribe().expect("client 3 after drop");
        assert_eq!(hub.active_clients(), 2);
    }

    #[tokio::test]
    async fn lagging_client_receives_lagged_error_and_filters_by_endpoint() {
        let hub = SseHub::with_capacity(10, 2);
        let mut g = hub.try_subscribe().expect("sub");

        let t1 = Uuid::new_v4();
        let t2 = Uuid::new_v4();
        let ep1 = Uuid::new_v4();
        let ep2 = Uuid::new_v4();
        hub.publish_endpoint_circuit(
            t1,
            ep1,
            &EndpointCircuit {
                state: "open".to_string(),
                consecutive_failures: 5,
                open_until: Some(Utc::now()),
            },
        );
        hub.publish_endpoint_circuit(
            t1,
            ep2,
            &EndpointCircuit {
                state: "closed".to_string(),
                consecutive_failures: 0,
                open_until: None,
            },
        );
        hub.publish_endpoint_circuit(
            t1,
            ep1,
            &EndpointCircuit {
                state: "closed".to_string(),
                consecutive_failures: 0,
                open_until: None,
            },
        );

        let err = g.rx.recv().await.unwrap_err();
        assert!(matches!(err, broadcast::error::RecvError::Lagged(_)));
        let item_ep2 = g.rx.recv().await.unwrap();
        assert!(item_ep2.matches_filter(t1, Some(ep2)));
        assert!(!item_ep2.matches_filter(t1, Some(ep1)));
        assert!(!item_ep2.matches_filter(t2, Some(ep2)));
        let item_ep1 = g.rx.recv().await.unwrap();
        assert!(item_ep1.matches_filter(t1, Some(ep1)));
        assert!(!item_ep1.matches_filter(t1, Some(ep2)));
        assert!(!item_ep1.matches_filter(t2, None));
    }
}
