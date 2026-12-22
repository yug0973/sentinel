-- 0006: what the API needs on top of the Phase 1 schema (§8).
--
-- config_preview holds the masked, non-secret view of a channel's config
-- (chat id, a bot token's last four characters, a webhook's host), written
-- alongside the sealed config. The API returns it instead of decrypting:
-- only the notifier ever opens a channel config (§11.2).
--
-- last_test_* record the outcome of POST /channels/:id/test, which the
-- notifier performs, so the dashboard can show whether the channel works.
ALTER TABLE notification_channels
  ADD COLUMN config_preview  jsonb       NOT NULL DEFAULT '{}',
  ADD COLUMN last_tested_at  timestamptz,
  ADD COLUMN last_test_error text;

-- Incident lists across a user's monitors page by (started_at, id).
CREATE INDEX incidents_started_idx ON incidents (started_at DESC, id DESC);
