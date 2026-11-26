-- Every webhook event we accept. The PRIMARY KEY on event_id is what makes
-- webhook processing idempotent: the same event can only be inserted once.
CREATE TABLE webhook_events (
  event_id        TEXT        PRIMARY KEY,
  type            TEXT        NOT NULL,
  payload         JSONB       NOT NULL,
  outcome         TEXT        CHECK (outcome IN ('applied', 'ignored')),
  outcome_reason  TEXT,
  received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at    TIMESTAMPTZ
);
