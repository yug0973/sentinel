-- 0004: incident state machine (§5).
--
-- Two more streaks on the monitor row, updated in the same transaction as the
-- result insert: consecutive slow successes (UP → DEGRADED) and consecutive
-- healthy successes (DEGRADED → UP). recent_flips holds the transitions into
-- or out of DOWN within the last 30 minutes, for flap detection (§5.3).
-- last_evaluated_for is the newest scheduled run the state machine has seen:
-- a result for an older run (a late redelivery) is recorded but not evaluated,
-- so the machine only ever moves forward in schedule order.
ALTER TABLE monitors
  ADD COLUMN consecutive_slow    integer       NOT NULL DEFAULT 0,
  ADD COLUMN consecutive_healthy integer       NOT NULL DEFAULT 0,
  ADD COLUMN recent_flips        timestamptz[] NOT NULL DEFAULT '{}',
  ADD COLUMN last_evaluated_for  timestamptz,
  ADD CONSTRAINT monitors_streaks_nonnegative CHECK (
    consecutive_failures >= 0 AND consecutive_successes >= 0
    AND consecutive_slow >= 0 AND consecutive_healthy >= 0
  );

-- Transactional outbox for incident notifications. Rows are written in the
-- same transaction as the state change that caused them, then published to
-- the notifications stream after commit. A crash between commit and publish
-- leaves published_at NULL, and the dispatcher's relay sends it later.
CREATE TABLE incident_events (
  id            bigserial PRIMARY KEY,
  incident_id   uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  monitor_id    uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  event_type    notification_event_type NOT NULL,
  occurred_at   timestamptz NOT NULL,
  published_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX incident_events_unpublished_idx ON incident_events (created_at)
  WHERE published_at IS NULL;
CREATE INDEX incident_events_incident_idx ON incident_events (incident_id, id);
