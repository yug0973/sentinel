-- 0005: notification delivery as durable work (§6.2).
--
-- One row per (incident, channel, event type, sequence) is the unit of
-- delivery: the notifier plans it, leases it, attempts it up to five times
-- and records the outcome. sequence is 0 for state-change events and n for
-- the n-th escalation reminder, so reminders are distinct rows.
--
-- deliver_after is both the schedule and the lease: quiet hours push it to
-- the end of the window, and a notifier working on a row pushes it forward
-- by the lease length, so a crashed notifier's rows become due again.
--
-- ADD VALUE is permitted inside a transaction on PostgreSQL 12+; the new
-- value is not used in this transaction.
ALTER TYPE delivery_status ADD VALUE IF NOT EXISTS 'cancelled';

ALTER TABLE notification_deliveries
  ADD COLUMN sequence      integer     NOT NULL DEFAULT 0,
  ADD COLUMN deliver_after timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_at    timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT notification_deliveries_sequence_nonnegative CHECK (sequence >= 0),
  ADD CONSTRAINT notification_deliveries_unique_work
    UNIQUE (incident_id, channel_id, event_type, sequence);

CREATE INDEX notification_deliveries_due_idx ON notification_deliveries (deliver_after)
  WHERE status = 'pending';
CREATE INDEX notification_deliveries_failed_idx ON notification_deliveries (channel_id, updated_at DESC)
  WHERE status = 'failed';
