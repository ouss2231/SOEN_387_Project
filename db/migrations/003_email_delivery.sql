
ALTER TABLE outbox_events
    ADD COLUMN delivery_body JSONB,
    ADD COLUMN delivery_provider TEXT,
    ADD COLUMN first_attempt_at TIMESTAMPTZ,
    ADD COLUMN lease_token UUID,
    ADD COLUMN lease_until TIMESTAMPTZ,
    ADD CONSTRAINT outbox_delivery_body_object CHECK (
        delivery_body IS NULL OR jsonb_typeof(delivery_body) = 'object'
    ),
    ADD CONSTRAINT outbox_lease_pair CHECK (
        (lease_token IS NULL) = (lease_until IS NULL)
    );

-- Existing pending events can be picked up; the first claim saves their email.
-- A crashed worker's lease expires, allowing another worker to retry the same send.
