-- 0001: initial schema (§7).
-- Forward-only. Never edit this file after merge; write a new migration.
-- The migrator runs each file inside a single transaction.

CREATE EXTENSION IF NOT EXISTS citext;

-- ─── Enums ──────────────────────────────────────────────────────────────────

CREATE TYPE monitor_type AS ENUM ('http', 'keyword', 'tcp', 'ssl');
CREATE TYPE keyword_match AS ENUM ('contains', 'not_contains');
CREATE TYPE monitor_status AS ENUM ('UP', 'DEGRADED', 'DOWN', 'PAUSED');
CREATE TYPE check_outcome AS ENUM ('success', 'degraded', 'failure');
CREATE TYPE error_class AS ENUM (
  'dns_failure', 'connection_refused', 'connection_reset', 'timeout',
  'tls_invalid', 'tls_expired', 'unexpected_status', 'keyword_missing',
  'keyword_present', 'redirect_loop', 'ssrf_blocked', 'unknown'
);
CREATE TYPE incident_status AS ENUM ('open', 'resolved');
CREATE TYPE incident_severity AS ENUM ('degraded', 'down');
CREATE TYPE incident_update_status AS ENUM ('investigating', 'identified', 'monitoring', 'resolved');
CREATE TYPE channel_type AS ENUM ('telegram', 'email', 'webhook', 'slack', 'discord');
CREATE TYPE notification_event_type AS ENUM ('opened', 'escalated', 'resolved', 'flapping_detected');
CREATE TYPE delivery_status AS ENUM ('pending', 'delivered', 'failed');

-- ─── updated_at maintenance ─────────────────────────────────────────────────

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ─── Identity ───────────────────────────────────────────────────────────────

CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email             citext NOT NULL UNIQUE,
  password_hash     text NOT NULL,
  timezone          text NOT NULL DEFAULT 'UTC',
  email_verified_at timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_format CHECK (email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')
);
CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Opaque session tokens; only the hash is stored. The UNIQUE constraint
-- provides the token_hash lookup index (§7.2 sessions_token_idx).
CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash   text NOT NULL,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  user_agent   text,
  ip           inet,
  CONSTRAINT sessions_token_hash_key UNIQUE (token_hash)
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE projects (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  name       text NOT NULL,
  slug       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT projects_user_slug_key UNIQUE (user_id, slug),
  CONSTRAINT projects_name_length CHECK (char_length(name) BETWEEN 1 AND 100),
  CONSTRAINT projects_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 64)
);

-- ─── Monitors ───────────────────────────────────────────────────────────────

CREATE TABLE monitors (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id             uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name                   text NOT NULL,
  type                   monitor_type NOT NULL,
  target                 text NOT NULL,
  method                 text NOT NULL DEFAULT 'GET',
  headers                jsonb NOT NULL DEFAULT '{}',
  body                   text,
  expected_status_codes  integer[] NOT NULL DEFAULT '{200}',
  keyword                text,
  keyword_match          keyword_match,
  interval_seconds       integer NOT NULL,
  timeout_ms             integer NOT NULL DEFAULT 10000,
  degraded_latency_ms    integer,
  failure_threshold      integer NOT NULL DEFAULT 3,
  recovery_threshold     integer NOT NULL DEFAULT 2,
  ssl_warn_days          integer NOT NULL DEFAULT 14,
  follow_redirects       boolean NOT NULL DEFAULT true,
  verify_tls             boolean NOT NULL DEFAULT true,
  regions                text[] NOT NULL DEFAULT '{default}',
  enabled                boolean NOT NULL DEFAULT true,
  paused_until           timestamptz,
  next_run_at            timestamptz NOT NULL,
  jitter_offset_ms       integer NOT NULL,
  last_dispatched_at     timestamptz,
  last_checked_at        timestamptz,
  current_status         monitor_status NOT NULL DEFAULT 'UP',
  consecutive_failures   integer NOT NULL DEFAULT 0,
  consecutive_successes  integer NOT NULL DEFAULT 0,
  flapping_until         timestamptz,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT monitors_name_length CHECK (char_length(name) BETWEEN 1 AND 200),
  CONSTRAINT monitors_target_length CHECK (char_length(target) BETWEEN 1 AND 2048),
  CONSTRAINT monitors_method CHECK (method IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS')),
  CONSTRAINT monitors_headers_object CHECK (jsonb_typeof(headers) = 'object'),
  CONSTRAINT monitors_interval_range CHECK (interval_seconds BETWEEN 30 AND 86400),
  CONSTRAINT monitors_timeout_range CHECK (timeout_ms BETWEEN 1 AND 30000),
  CONSTRAINT monitors_timeout_within_interval CHECK (timeout_ms <= interval_seconds * 1000),
  CONSTRAINT monitors_degraded_latency_positive CHECK (degraded_latency_ms IS NULL OR degraded_latency_ms > 0),
  CONSTRAINT monitors_thresholds CHECK (failure_threshold BETWEEN 1 AND 100 AND recovery_threshold BETWEEN 1 AND 100),
  CONSTRAINT monitors_ssl_warn_days CHECK (ssl_warn_days BETWEEN 1 AND 365),
  CONSTRAINT monitors_status_codes CHECK (
    cardinality(expected_status_codes) BETWEEN 1 AND 50
    AND 100 <= ALL (expected_status_codes) AND 599 >= ALL (expected_status_codes)
  ),
  CONSTRAINT monitors_regions_nonempty CHECK (cardinality(regions) >= 1),
  CONSTRAINT monitors_keyword_complete CHECK (
    type <> 'keyword' OR (keyword IS NOT NULL AND char_length(keyword) > 0 AND keyword_match IS NOT NULL)
  ),
  CONSTRAINT monitors_jitter_within_interval CHECK (
    jitter_offset_ms >= 0 AND jitter_offset_ms < interval_seconds * 1000
  ),
  CONSTRAINT monitors_counters_nonnegative CHECK (consecutive_failures >= 0 AND consecutive_successes >= 0)
);
CREATE TRIGGER monitors_set_updated_at BEFORE UPDATE ON monitors
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The scheduler's hot path. Partial: only dispatchable monitors matter (§7.2).
CREATE INDEX monitors_due_idx ON monitors (next_run_at)
  WHERE enabled = true AND paused_until IS NULL;
CREATE INDEX monitors_project_idx ON monitors (project_id);

-- ─── Check results: partitioned by day ──────────────────────────────────────

CREATE TABLE check_results (
  id              bigserial NOT NULL,
  monitor_id      uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  scheduled_for   timestamptz NOT NULL,
  executed_at     timestamptz NOT NULL,
  region          text NOT NULL,
  outcome         check_outcome NOT NULL,
  status_code     integer,
  latency_ms      integer,
  dns_ms          integer,
  connect_ms      integer,
  tls_ms          integer,
  ttfb_ms         integer,
  error_class     error_class,
  error_message   text,
  body_hash       text,
  tls_expires_at  timestamptz,
  -- The primary key must include the partition key.
  PRIMARY KEY (id, scheduled_for),
  -- The idempotency guarantee (§3.5): a redelivered job writes nothing.
  CONSTRAINT check_results_run_key UNIQUE (monitor_id, scheduled_for, region),
  CONSTRAINT check_results_failure_has_class CHECK (outcome <> 'failure' OR error_class IS NOT NULL)
) PARTITION BY RANGE (scheduled_for);

CREATE INDEX check_results_monitor_time_idx ON check_results (monitor_id, scheduled_for DESC);

-- Creates one partition per UTC day for [p_start, p_start + p_days).
-- Idempotent and safe to call concurrently. Returns the partitions it created.
CREATE FUNCTION ensure_check_results_partitions(p_start date, p_days integer)
RETURNS SETOF text
LANGUAGE plpgsql AS $$
DECLARE
  v_day       date;
  v_partition text;
BEGIN
  IF p_days < 1 OR p_days > 366 THEN
    RAISE EXCEPTION 'p_days must be between 1 and 366, got %', p_days;
  END IF;

  -- Serialise concurrent callers (N dispatchers) so CREATE never races.
  PERFORM pg_advisory_xact_lock(hashtext('sentinel.check_results_partitions'));

  FOR i IN 0 .. p_days - 1 LOOP
    v_day := p_start + i;
    v_partition := format('check_results_p%s', to_char(v_day, 'YYYYMMDD'));
    IF to_regclass(v_partition) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE %I PARTITION OF check_results FOR VALUES FROM (%L) TO (%L)',
        v_partition,
        v_day::timestamp AT TIME ZONE 'UTC',
        (v_day + 1)::timestamp AT TIME ZONE 'UTC'
      );
      RETURN NEXT v_partition;
    END IF;
  END LOOP;
END;
$$;

-- Detaches and drops every daily partition whose day is before p_before (§7.3).
-- Returns the partitions it dropped.
CREATE FUNCTION drop_check_results_partitions_before(p_before date)
RETURNS SETOF text
LANGUAGE plpgsql AS $$
DECLARE
  v_partition text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('sentinel.check_results_partitions'));

  FOR v_partition IN
    SELECT child.relname
    FROM pg_inherits
    JOIN pg_class parent ON parent.oid = pg_inherits.inhparent
    JOIN pg_class child  ON child.oid  = pg_inherits.inhrelid
    WHERE parent.relname = 'check_results'
      AND child.relname ~ '^check_results_p[0-9]{8}$'
      AND to_date(substring(child.relname::text FROM 16), 'YYYYMMDD') < p_before
    ORDER BY child.relname
  LOOP
    EXECUTE format('ALTER TABLE check_results DETACH PARTITION %I', v_partition);
    EXECUTE format('DROP TABLE %I', v_partition);
    RETURN NEXT v_partition;
  END LOOP;
END;
$$;

-- Yesterday through a week ahead, so a fresh database accepts results immediately.
SELECT ensure_check_results_partitions((now() AT TIME ZONE 'UTC')::date - 1, 9);

-- ─── Rollups (§7.3) ─────────────────────────────────────────────────────────

CREATE TABLE check_results_hourly (
  monitor_id     uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  bucket         timestamptz NOT NULL,
  region         text NOT NULL,
  total          integer NOT NULL,
  success_count  integer NOT NULL,
  degraded_count integer NOT NULL,
  failure_count  integer NOT NULL,
  p50_ms         double precision,
  p95_ms         double precision,
  p99_ms         double precision,
  min_ms         integer,
  max_ms         integer,
  PRIMARY KEY (monitor_id, bucket, region),
  CONSTRAINT check_results_hourly_counts CHECK (
    total >= 0 AND success_count + degraded_count + failure_count = total
  )
);

CREATE TABLE check_results_daily (
  monitor_id     uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  bucket         timestamptz NOT NULL,
  region         text NOT NULL,
  total          integer NOT NULL,
  success_count  integer NOT NULL,
  degraded_count integer NOT NULL,
  failure_count  integer NOT NULL,
  p50_ms         double precision,
  p95_ms         double precision,
  p99_ms         double precision,
  min_ms         integer,
  max_ms         integer,
  PRIMARY KEY (monitor_id, bucket, region),
  CONSTRAINT check_results_daily_counts CHECK (
    total >= 0 AND success_count + degraded_count + failure_count = total
  )
);

-- ─── Incidents ──────────────────────────────────────────────────────────────

CREATE TABLE incidents (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  monitor_id        uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  status            incident_status NOT NULL DEFAULT 'open',
  severity          incident_severity NOT NULL,
  started_at        timestamptz NOT NULL,
  resolved_at       timestamptz,
  duration_seconds  integer,
  cause_error_class error_class,
  cause_message     text,
  acknowledged_at   timestamptz,
  escalation_count  integer NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT incidents_resolution_consistent CHECK (
    (status = 'open' AND resolved_at IS NULL AND duration_seconds IS NULL)
    OR (status = 'resolved' AND resolved_at IS NOT NULL AND resolved_at >= started_at
        AND duration_seconds IS NOT NULL AND duration_seconds >= 0)
  ),
  CONSTRAINT incidents_escalation_nonnegative CHECK (escalation_count >= 0)
);

CREATE INDEX incidents_open_idx ON incidents (monitor_id, started_at DESC)
  WHERE status = 'open';
CREATE INDEX incidents_monitor_started_idx ON incidents (monitor_id, started_at DESC);
-- At most one open incident per monitor: the state machine escalates rather than opening a second.
CREATE UNIQUE INDEX incidents_one_open_per_monitor ON incidents (monitor_id)
  WHERE status = 'open';

CREATE TABLE incident_updates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  status      incident_update_status NOT NULL,
  message     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT incident_updates_message_length CHECK (char_length(message) BETWEEN 1 AND 5000)
);
CREATE INDEX incident_updates_incident_idx ON incident_updates (incident_id, created_at DESC);

-- ─── Notifications ──────────────────────────────────────────────────────────

CREATE TABLE notification_channels (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type                        channel_type NOT NULL,
  name                        text NOT NULL,
  config_encrypted            bytea NOT NULL,
  config_iv                   bytea NOT NULL,
  config_tag                  bytea NOT NULL,
  enabled                     boolean NOT NULL DEFAULT true,
  quiet_hours                 jsonb,
  escalation_interval_minutes integer NOT NULL DEFAULT 30,
  max_escalations             integer NOT NULL DEFAULT 3,
  verified_at                 timestamptz,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_channels_name_length CHECK (char_length(name) BETWEEN 1 AND 100),
  -- AES-256-GCM: 12-byte IV, 16-byte auth tag (§11.2).
  CONSTRAINT notification_channels_iv_length CHECK (octet_length(config_iv) = 12),
  CONSTRAINT notification_channels_tag_length CHECK (octet_length(config_tag) = 16),
  CONSTRAINT notification_channels_escalation CHECK (
    escalation_interval_minutes BETWEEN 1 AND 1440 AND max_escalations BETWEEN 0 AND 50
  ),
  CONSTRAINT notification_channels_quiet_hours_object CHECK (
    quiet_hours IS NULL OR jsonb_typeof(quiet_hours) = 'object'
  )
);
CREATE INDEX notification_channels_user_idx ON notification_channels (user_id);

CREATE TABLE monitor_channels (
  monitor_id   uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  channel_id   uuid NOT NULL REFERENCES notification_channels (id) ON DELETE CASCADE,
  min_severity incident_severity NOT NULL DEFAULT 'degraded',
  PRIMARY KEY (monitor_id, channel_id)
);
CREATE INDEX monitor_channels_channel_idx ON monitor_channels (channel_id);

CREATE TABLE notification_deliveries (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id  uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  channel_id   uuid NOT NULL REFERENCES notification_channels (id) ON DELETE CASCADE,
  event_type   notification_event_type NOT NULL,
  status       delivery_status NOT NULL DEFAULT 'pending',
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text,
  delivered_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT notification_deliveries_attempts_nonnegative CHECK (attempts >= 0),
  CONSTRAINT notification_deliveries_delivered_consistent CHECK (
    (status = 'delivered') = (delivered_at IS NOT NULL)
  )
);
CREATE INDEX notification_deliveries_incident_idx ON notification_deliveries (incident_id);
CREATE INDEX notification_deliveries_channel_idx ON notification_deliveries (channel_id, created_at DESC);

-- ─── Status pages ───────────────────────────────────────────────────────────

CREATE TABLE status_pages (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id                uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  slug                      text NOT NULL,
  custom_domain             text,
  custom_domain_verified_at timestamptz,
  title                     text NOT NULL,
  description               text NOT NULL DEFAULT '',
  published                 boolean NOT NULL DEFAULT false,
  show_uptime_percentage    boolean NOT NULL DEFAULT true,
  show_latency              boolean NOT NULL DEFAULT false,
  theme                     jsonb NOT NULL DEFAULT '{}',
  created_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT status_pages_slug_key UNIQUE (slug),
  CONSTRAINT status_pages_custom_domain_key UNIQUE (custom_domain),
  CONSTRAINT status_pages_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 64),
  CONSTRAINT status_pages_custom_domain_lowercase CHECK (custom_domain IS NULL OR custom_domain = lower(custom_domain)),
  CONSTRAINT status_pages_title_length CHECK (char_length(title) BETWEEN 1 AND 200),
  CONSTRAINT status_pages_theme_object CHECK (jsonb_typeof(theme) = 'object')
);
CREATE INDEX status_pages_project_idx ON status_pages (project_id);

CREATE TABLE status_page_monitors (
  status_page_id uuid NOT NULL REFERENCES status_pages (id) ON DELETE CASCADE,
  monitor_id     uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  display_name   text NOT NULL,
  sort_order     integer NOT NULL DEFAULT 0,
  group_name     text,
  PRIMARY KEY (status_page_id, monitor_id)
);
CREATE INDEX status_page_monitors_monitor_idx ON status_page_monitors (monitor_id);

CREATE TABLE maintenance_windows (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  monitor_id uuid NOT NULL REFERENCES monitors (id) ON DELETE CASCADE,
  title      text NOT NULL,
  starts_at  timestamptz NOT NULL,
  ends_at    timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT maintenance_windows_ordered CHECK (ends_at > starts_at)
);
CREATE INDEX maintenance_windows_monitor_idx ON maintenance_windows (monitor_id, starts_at);

-- ─── Operations ─────────────────────────────────────────────────────────────

CREATE TABLE audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid REFERENCES users (id) ON DELETE SET NULL,
  action      text NOT NULL,
  entity_type text NOT NULL,
  entity_id   text,
  metadata    jsonb NOT NULL DEFAULT '{}',
  ip          inet,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_user_idx ON audit_log (user_id, created_at DESC);

CREATE TABLE scheduled_tasks (
  name              text PRIMARY KEY,
  interval_seconds  integer NOT NULL,
  next_run_at       timestamptz NOT NULL,
  last_started_at   timestamptz,
  last_completed_at timestamptz,
  last_error        text,
  CONSTRAINT scheduled_tasks_interval_positive CHECK (interval_seconds > 0)
);
