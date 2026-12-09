-- API access and create idempotency.

-- One row per client (a phone, a browser). Only a hash of each token is stored.
CREATE TABLE devices (
  id           uuid PRIMARY KEY,
  name         text NOT NULL CHECK (name <> ''),
  token_sha256 char(64) NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  revoked_at   timestamptz
);
CREATE UNIQUE INDEX devices_active_name ON devices (name) WHERE revoked_at IS NULL;

-- Hash of the body that created each record, so a retried create can be told
-- apart from a different record reusing the same ID.
CREATE TABLE create_receipts (
  record_type text NOT NULL,
  record_id   uuid NOT NULL,
  body_sha256 char(64) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (record_type, record_id)
);
