CREATE TABLE IF NOT EXISTS clinics(id SERIAL PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS queues(id SERIAL PRIMARY KEY, clinic_id INT NOT NULL REFERENCES clinics,
  date DATE NOT NULL DEFAULT CURRENT_DATE, last_token INT NOT NULL DEFAULT 0, UNIQUE(clinic_id,date));
CREATE TABLE IF NOT EXISTS tokens(id UUID PRIMARY KEY DEFAULT gen_random_uuid(), queue_id INT NOT NULL REFERENCES queues,
  number INT NOT NULL, name TEXT NOT NULL, phone TEXT, status TEXT NOT NULL DEFAULT 'waiting'
  CHECK (status IN ('waiting','called','done','skipped')),
  created_at TIMESTAMPTZ DEFAULT now(), called_at TIMESTAMPTZ, done_at TIMESTAMPTZ, UNIQUE(queue_id,number));
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS priority INT NOT NULL DEFAULT 0;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS request_key TEXT UNIQUE;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS deferred_positions INT NOT NULL DEFAULT 0;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS late_used BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS travel_minutes INT;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS push_subscription JSONB;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS leave_alert_sent_at TIMESTAMPTZ;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS call_alert_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS call_alert_sent_at TIMESTAMPTZ;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS estimate_min INT;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS estimate_max INT;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS actual_wait_minutes NUMERIC;
CREATE UNIQUE INDEX IF NOT EXISTS one_called ON tokens(queue_id) WHERE status='called';
DROP INDEX IF EXISTS waiting_order;
CREATE INDEX IF NOT EXISTS waiting_order_with_late ON tokens(queue_id,priority DESC,(number+deferred_positions),number DESC) WHERE status='waiting';
CREATE INDEX IF NOT EXISTS completed_visits_by_queue ON tokens(queue_id,done_at DESC) WHERE status='done';
CREATE INDEX IF NOT EXISTS subscribed_waiting_tokens ON tokens(queue_id,created_at) WHERE status='waiting' AND push_subscription IS NOT NULL;
CREATE INDEX IF NOT EXISTS pending_call_alerts ON tokens(queue_id) WHERE status='called'
  AND call_alert_enabled=TRUE AND push_subscription IS NOT NULL AND call_alert_sent_at IS NULL;
CREATE TABLE IF NOT EXISTS staff_commands(
  id UUID PRIMARY KEY,
  action TEXT NOT NULL,
  target_id UUID,
  payload JSONB NOT NULL,
  result JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS staff_commands_created_at ON staff_commands(created_at);
