CREATE TABLE IF NOT EXISTS delivery_attempts (
    id uuid PRIMARY KEY,
    delivery_id uuid NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    attempt_no int NOT NULL CHECK (attempt_no >= 1),
    started_at timestamptz NOT NULL,
    duration_ms int NOT NULL CHECK (duration_ms >= 0),
    http_status int NULL,
    error_class text NOT NULL CHECK (
        error_class IN ('none', 'dns', 'connect', 'tls', 'timeout', 'http_4xx', 'http_5xx', 'other')
    ),
    response_snippet text NULL CHECK (response_snippet IS NULL OR octet_length(response_snippet) <= 2048),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_delivery_attempts_delivery_attempt
    ON delivery_attempts (delivery_id, attempt_no ASC);
