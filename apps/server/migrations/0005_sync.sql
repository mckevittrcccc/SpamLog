-- Sync from devices.

-- History rows stay immutable, except inside a transaction that sets
-- spamlog.purge: the sync endpoint does that only to apply a delete the user
-- made on a device (and the supersedes relinking that goes with it).
CREATE OR REPLACE FUNCTION spamlog_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('spamlog.purge', true) = 'on' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% rows are immutable; write a superseding row instead', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END $$;

-- Every op a device has had applied, so a resent op is recognized.
CREATE TABLE sync_ops (
  op_id       uuid PRIMARY KEY,
  device_id   uuid NOT NULL REFERENCES devices (id),
  op          text NOT NULL CHECK (op IN ('insert', 'update', 'delete')),
  record_type text NOT NULL,
  record_id   uuid NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- A device may create a number the server already has under another ID.
-- The device's ID becomes an alias for the existing row.
CREATE TABLE phone_number_aliases (
  alias_id        uuid PRIMARY KEY,
  phone_number_id uuid NOT NULL REFERENCES phone_numbers (id) ON DELETE CASCADE
);

-- Short single-use codes that a new device trades for its own token.
CREATE TABLE pairing_codes (
  code_sha256       char(64) PRIMARY KEY,
  created_by        uuid NOT NULL REFERENCES devices (id),
  expires_at        timestamptz NOT NULL,
  claimed_at        timestamptz,
  claimed_device_id uuid REFERENCES devices (id)
);
