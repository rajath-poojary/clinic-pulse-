CREATE TABLE IF NOT EXISTS clinics(id SERIAL PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS clinic_day_state(
  clinic_id INT PRIMARY KEY REFERENCES clinics ON DELETE CASCADE,
  active_date DATE NOT NULL,
  active_batch INT NOT NULL DEFAULT 1
);
ALTER TABLE clinic_day_state ADD COLUMN IF NOT EXISTS active_batch INT NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS queues(id SERIAL PRIMARY KEY, clinic_id INT NOT NULL REFERENCES clinics,
  date DATE NOT NULL DEFAULT CURRENT_DATE, batch_number INT NOT NULL DEFAULT 1,
  last_token INT NOT NULL DEFAULT 0);
ALTER TABLE queues ADD COLUMN IF NOT EXISTS batch_number INT NOT NULL DEFAULT 1;
ALTER TABLE queues DROP CONSTRAINT IF EXISTS queues_clinic_id_date_key;
CREATE UNIQUE INDEX IF NOT EXISTS queues_clinic_date_batch
  ON queues(clinic_id,date,batch_number);
CREATE OR REPLACE FUNCTION clinic_current_date(target_clinic_id INT) RETURNS DATE
LANGUAGE SQL STABLE AS $$
  SELECT GREATEST(CURRENT_DATE, COALESCE(
    (SELECT active_date FROM clinic_day_state WHERE clinic_id=target_clinic_id),
    CURRENT_DATE))
$$;
CREATE OR REPLACE FUNCTION clinic_current_batch(target_clinic_id INT) RETURNS INT
LANGUAGE SQL STABLE AS $$
  SELECT COALESCE((
    SELECT CASE WHEN active_date<CURRENT_DATE THEN 1 ELSE active_batch END
    FROM clinic_day_state WHERE clinic_id=target_clinic_id
  ),1)
$$;
CREATE TABLE IF NOT EXISTS tokens(id UUID PRIMARY KEY DEFAULT gen_random_uuid(), queue_id INT NOT NULL REFERENCES queues,
  number INT NOT NULL, name TEXT NOT NULL, phone TEXT, status TEXT NOT NULL DEFAULT 'waiting'
  CHECK (status IN ('waiting','called','done','skipped','cancelled')),
  created_at TIMESTAMPTZ DEFAULT now(), called_at TIMESTAMPTZ, done_at TIMESTAMPTZ, UNIQUE(queue_id,number));
ALTER TABLE tokens DROP CONSTRAINT IF EXISTS tokens_status_check;
ALTER TABLE tokens ADD CONSTRAINT tokens_status_check
  CHECK (status IN ('waiting','called','done','skipped','cancelled'));
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS priority INT NOT NULL DEFAULT 0;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS request_key TEXT UNIQUE;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS walk_in BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS deferred_positions INT NOT NULL DEFAULT 0;
ALTER TABLE tokens ADD COLUMN IF NOT EXISTS queue_position BIGINT;
UPDATE tokens SET queue_position=number+deferred_positions WHERE queue_position IS NULL;
ALTER TABLE tokens ALTER COLUMN queue_position SET DEFAULT 0;
ALTER TABLE tokens ALTER COLUMN queue_position SET NOT NULL;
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
DROP INDEX IF EXISTS waiting_order_with_late;
CREATE INDEX IF NOT EXISTS waiting_order_with_queue_position
  ON tokens(queue_id,priority DESC,queue_position,number DESC) WHERE status='waiting';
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
