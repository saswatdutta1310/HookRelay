CREATE TABLE IF NOT EXISTS events (
    id uuid PRIMARY KEY,
    tenant_id uuid NULL,
    type text NOT NULL,
    payload jsonb NOT NULL,
    sequence bigint NULL,
    idempotency_key text NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_events_created_id ON events (created_at DESC, id DESC);
