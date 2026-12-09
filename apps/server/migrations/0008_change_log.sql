-- Every change to a synced record, in order, so devices can pull what they
-- don't have. `device_id` is the device whose push caused the change (set by
-- sync with spamlog.device), so that device isn't sent its own changes back.
CREATE TABLE changes (
  seq         bigserial PRIMARY KEY,
  record_type text NOT NULL,
  record_id   uuid NOT NULL,
  op          text NOT NULL CHECK (op IN ('upsert', 'delete')),
  device_id   uuid,
  changed_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION spamlog_log_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE device uuid := nullif(current_setting('spamlog.device', true), '')::uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO changes (record_type, record_id, op, device_id) VALUES (TG_TABLE_NAME, OLD.id, 'delete', device);
    RETURN OLD;
  END IF;
  INSERT INTO changes (record_type, record_id, op, device_id) VALUES (TG_TABLE_NAME, NEW.id, 'upsert', device);
  RETURN NEW;
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'phone_numbers', 'calls', 'call_numbers', 'entities', 'entity_aliases', 'evidence', 'evidence_links',
    'custody_events', 'observations', 'assertions', 'assertion_support', 'dnc_registrations'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION spamlog_log_change()',
      t || '_log_change', t
    );
  END LOOP;
END $$;

-- What already exists, parents before children, so a first pull rebuilds everything.
INSERT INTO changes (record_type, record_id, op)
  SELECT 'phone_numbers', id, 'upsert' FROM phone_numbers ORDER BY created_at, id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'calls', id, 'upsert' FROM calls ORDER BY recorded_at, id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'call_numbers', id, 'upsert' FROM call_numbers ORDER BY id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'entities', id, 'upsert' FROM entities ORDER BY merged_into_id IS NOT NULL, created_at, id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'entity_aliases', id, 'upsert' FROM entity_aliases ORDER BY id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'evidence', id, 'upsert' FROM evidence ORDER BY imported_at, id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'evidence_links', id, 'upsert' FROM evidence_links ORDER BY id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'custody_events', id, 'upsert' FROM custody_events ORDER BY occurred_at, id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'observations', id, 'upsert' FROM observations ORDER BY created_at, id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'assertions', id, 'upsert' FROM assertions ORDER BY created_at, id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'assertion_support', id, 'upsert' FROM assertion_support ORDER BY id;
INSERT INTO changes (record_type, record_id, op)
  SELECT 'dnc_registrations', id, 'upsert' FROM dnc_registrations ORDER BY registered_at, id;
