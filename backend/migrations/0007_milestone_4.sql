-- Milestone 4: Multi-tenancy (tenants, api_keys), default tenant backfill,
-- NOT NULL tenant_id across endpoints, events, and deliveries, and tenant indexes.

CREATE TABLE IF NOT EXISTS tenants (
    id uuid PRIMARY KEY,
    name text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_keys (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name text NOT NULL,
    prefix text NOT NULL UNIQUE,
    key_hash bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NULL,
    revoked_at timestamptz NULL
);

CREATE INDEX IF NOT EXISTS idx_api_keys_tenant_created
    ON api_keys (tenant_id, created_at DESC, id DESC);

ALTER TABLE deliveries
    ADD COLUMN IF NOT EXISTS tenant_id uuid NULL;

DO $$
DECLARE
    default_tenant_id uuid;
BEGIN
    INSERT INTO tenants (id, name)
    VALUES ('00000000-0000-0000-0000-000000000001'::uuid, 'default')
    ON CONFLICT (name) DO NOTHING;

    SELECT id INTO default_tenant_id FROM tenants WHERE name = 'default';

    UPDATE endpoints
    SET tenant_id = default_tenant_id
    WHERE tenant_id IS NULL;

    UPDATE events
    SET tenant_id = default_tenant_id
    WHERE tenant_id IS NULL;

    UPDATE deliveries d
    SET tenant_id = e.tenant_id
    FROM events e
    WHERE d.event_id = e.id
      AND d.tenant_id IS NULL;

    UPDATE deliveries
    SET tenant_id = default_tenant_id
    WHERE tenant_id IS NULL;
END $$;

ALTER TABLE endpoints
    ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE events
    ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE deliveries
    ALTER COLUMN tenant_id SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'endpoints'::regclass AND conname = 'endpoints_tenant_id_fkey'
    ) THEN
        ALTER TABLE endpoints
            ADD CONSTRAINT endpoints_tenant_id_fkey
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'events'::regclass AND conname = 'events_tenant_id_fkey'
    ) THEN
        ALTER TABLE events
            ADD CONSTRAINT events_tenant_id_fkey
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'deliveries'::regclass AND conname = 'deliveries_tenant_id_fkey'
    ) THEN
        ALTER TABLE deliveries
            ADD CONSTRAINT deliveries_tenant_id_fkey
            FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE;
    END IF;
END $$;

DROP INDEX IF EXISTS idx_events_tenant_idempotency_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_events_tenant_idempotency_key
    ON events (tenant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_endpoints_tenant_created
    ON endpoints (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_events_tenant_created
    ON events (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_deliveries_tenant_created
    ON deliveries (tenant_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_deliveries_tenant_state
    ON deliveries (tenant_id, state);
