CREATE TABLE IF NOT EXISTS endpoints (
    id uuid PRIMARY KEY,
    tenant_id uuid NULL,
    url text NOT NULL,
    description text NOT NULL DEFAULT '',
    event_types text[] NOT NULL DEFAULT '{}',
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'degraded', 'paused', 'disabled')),
    timeout_ms int NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 30000),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_endpoints_created_id ON endpoints (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_endpoints_status ON endpoints (status);

CREATE TABLE IF NOT EXISTS endpoint_secrets (
    id uuid PRIMARY KEY,
    endpoint_id uuid NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
    secret text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS idx_endpoint_secrets_endpoint_id ON endpoint_secrets (endpoint_id);
