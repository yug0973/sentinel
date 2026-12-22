-- 0003: the dispatcher resumes monitors whose pause has expired on every
-- tick. This partial index keeps that scan proportional to paused monitors,
-- not to all monitors.

CREATE INDEX monitors_paused_until_idx ON monitors (paused_until)
  WHERE paused_until IS NOT NULL;
