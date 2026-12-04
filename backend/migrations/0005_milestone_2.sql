-- Milestone 2: Async delivery states, max_attempts, attempt next_retry_at,
-- event request_hash & idempotency unique index, and worker claim indexes.

DO $$
DECLARE
    constraint_name text;
BEGIN
    SELECT c.conname INTO constraint_name
    FROM pg_constraint c
    WHERE c.conrelid = 'deliveries'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%state%'
    LIMIT 1;

    IF constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE deliveries DROP CONSTRAINT %I', constraint_name);
    END IF;
END $$;

UPDATE deliveries
SET state = 'dead'
WHERE state = 'failed';

ALTER TABLE deliveries
    ADD CONSTRAINT deliveries_state_check
    CHECK (state IN ('pending', 'delivering', 'retrying', 'succeeded', 'dead', 'blocked'));

ALTER TABLE deliveries
    ALTER COLUMN last_error_class DROP NOT NULL;

ALTER TABLE deliveries
    ADD COLUMN IF NOT EXISTS max_attempts int NOT NULL DEFAULT 8 CHECK (max_attempts >= 1);

ALTER TABLE delivery_attempts
    ADD COLUMN IF NOT EXISTS next_retry_at timestamptz NULL;

ALTER TABLE events
    ADD COLUMN IF NOT EXISTS request_hash text NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_events_tenant_idempotency_key
    ON events (
        COALESCE(tenant_id, '00000000-0000-0000-0000-000000000000'::uuid),
        idempotency_key
    )
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_deliveries_state_next_attempt
    ON deliveries (state, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_deliveries_delivering_lease
    ON deliveries (locked_until)
    WHERE state = 'delivering';
