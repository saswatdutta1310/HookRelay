CREATE TABLE IF NOT EXISTS deliveries (
    id uuid PRIMARY KEY,
    event_id uuid NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    endpoint_id uuid NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
    state text NOT NULL CHECK (state IN ('succeeded', 'failed')),
    attempt_count int NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NULL,
    locked_until timestamptz NULL,
    last_error_class text NOT NULL CHECK (
        last_error_class IN ('none', 'dns', 'connect', 'tls', 'timeout', 'http_4xx', 'http_5xx', 'other')
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_deliveries_created_id ON deliveries (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_event_id ON deliveries (event_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_endpoint_id ON deliveries (endpoint_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_state ON deliveries (state);
