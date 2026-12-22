-- 0007: rollups and retention (§7.3).
--
-- Each scheduled task records how far it has rolled up in `watermark`, so a
-- task that missed runs (every dispatcher down, a failed run) catches up from
-- where it stopped instead of leaving a gap. The two rollup tasks start due
-- now; their first run rolls up whatever raw history is still retained.
ALTER TABLE scheduled_tasks ADD COLUMN watermark timestamptz;

INSERT INTO scheduled_tasks (name, interval_seconds, next_run_at) VALUES
  ('rollup-hourly', 3600, now()),
  ('rollup-daily', 86400, now())
ON CONFLICT (name) DO NOTHING;
