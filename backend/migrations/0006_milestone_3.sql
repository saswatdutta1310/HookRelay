-- Milestone 3: Standard Webhooks signing error_detail, blocked error_class,
-- durable per-endpoint circuit breaker columns, and probe tracking.

ALTER TABLE delivery_attempts
    ADD COLUMN IF NOT EXISTS error_detail text NULL;

DO $$
DECLARE
    constraint_name text;
BEGIN
    SELECT c.conname INTO constraint_name
    FROM pg_constraint c
    WHERE c.conrelid = 'deliveries'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%last_error_class%'
    LIMIT 1;

    IF constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE deliveries DROP CONSTRAINT %I', constraint_name);
    END IF;
END $$;

ALTER TABLE deliveries
    ADD CONSTRAINT deliveries_last_error_class_check
    CHECK (
        last_error_class IS NULL
        OR last_error_class IN (
            'none', 'dns', 'connect', 'tls', 'timeout', 'http_4xx', 'http_5xx', 'blocked', 'other'
        )
    );

DO $$
DECLARE
    constraint_name text;
BEGIN
    SELECT c.conname INTO constraint_name
    FROM pg_constraint c
    WHERE c.conrelid = 'delivery_attempts'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%error_class%'
    LIMIT 1;

    IF constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE delivery_attempts DROP CONSTRAINT %I', constraint_name);
    END IF;
END $$;

ALTER TABLE delivery_attempts
    ADD CONSTRAINT delivery_attempts_error_class_check
    CHECK (
        error_class IN (
            'none', 'dns', 'connect', 'tls', 'timeout', 'http_4xx', 'http_5xx', 'blocked', 'other'
        )
    );

ALTER TABLE endpoints
    ADD COLUMN IF NOT EXISTS circuit_state text NOT NULL DEFAULT 'closed'
        CHECK (circuit_state IN ('closed', 'open', 'half_open')),
    ADD COLUMN IF NOT EXISTS consecutive_failures int NOT NULL DEFAULT 0
        CHECK (consecutive_failures >= 0),
    ADD COLUMN IF NOT EXISTS circuit_opened_at timestamptz NULL,
    ADD COLUMN IF NOT EXISTS circuit_open_until timestamptz NULL,
    ADD COLUMN IF NOT EXISTS circuit_probe_in_flight boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS circuit_open_count int NOT NULL DEFAULT 0
        CHECK (circuit_open_count >= 0);

ALTER TABLE deliveries
    ADD COLUMN IF NOT EXISTS is_circuit_probe boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_endpoints_circuit_state_open_until
    ON endpoints (circuit_state, circuit_open_until);

CREATE INDEX IF NOT EXISTS idx_endpoint_secrets_endpoint_expires
    ON endpoint_secrets (endpoint_id, expires_at);
