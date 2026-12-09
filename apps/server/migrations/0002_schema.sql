-- SpamLog core schema. Enum types and rule functions come from
-- 0001_generated_types.sql; state-machine triggers from 0003.
--
-- Conventions
--   * IDs are client-generated UUIDv7.
--   * Unknown is NULL plus an explicit precision or tri-state, never a fake default.
--   * Historical rows (observations, assertions, evidence, custody) are
--     immutable: corrections are new rows with supersedes_id.
--   * Mutable rows carry `revision`, bumped automatically on update.

-- ---------------------------------------------------------------------------
-- Shared trigger functions

CREATE FUNCTION spamlog_forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable; write a superseding row instead', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END $$;

CREATE FUNCTION spamlog_bump_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.revision := OLD.revision + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------------
-- Calls and numbers

CREATE TABLE calls (
  id                  uuid PRIMARY KEY,
  occurred_at         timestamptz,
  occurred_precision  occurred_precision NOT NULL DEFAULT 'unknown',
  occurred_tz         text,
  recorded_at         timestamptz NOT NULL DEFAULT now(),
  direction           call_direction NOT NULL DEFAULT 'unknown',
  answered            answered_state NOT NULL DEFAULT 'unknown',
  duration_seconds    integer CHECK (duration_seconds >= 0),
  caller_id_presented tri_state NOT NULL DEFAULT 'unknown',
  intake_status       intake_status NOT NULL DEFAULT 'draft',
  notes               text NOT NULL DEFAULT '',
  revision            integer NOT NULL DEFAULT 1,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT calls_time_matches_precision
    CHECK ((occurred_at IS NULL) = (occurred_precision = 'unknown'))
);
CREATE INDEX calls_occurred_at_idx ON calls (occurred_at);

CREATE TABLE phone_numbers (
  id         uuid PRIMARY KEY,
  e164       text NOT NULL UNIQUE CHECK (e164 ~ '^\+[1-9][0-9]{1,14}$'),
  label      text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A number as it appeared on one call. raw_display keeps the original
-- formatting; phone_number_id is null when the display could not be parsed.
CREATE TABLE call_numbers (
  id              uuid PRIMARY KEY,
  call_id         uuid NOT NULL REFERENCES calls (id),
  phone_number_id uuid REFERENCES phone_numbers (id),
  role            call_number_role NOT NULL,
  raw_display     text NOT NULL CHECK (raw_display <> '')
);
CREATE INDEX call_numbers_call_idx ON call_numbers (call_id);
CREATE INDEX call_numbers_number_idx ON call_numbers (phone_number_id);

-- ---------------------------------------------------------------------------
-- Entities

CREATE TABLE entities (
  id             uuid PRIMARY KEY,
  kind           entity_kind NOT NULL,
  display_name   text NOT NULL CHECK (display_name <> ''),
  provisional    boolean NOT NULL DEFAULT true,
  merged_into_id uuid REFERENCES entities (id) CHECK (merged_into_id <> id),
  notes          text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now(),
  revision       integer NOT NULL DEFAULT 1,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Merges are one level deep: the target must be unmerged and the merged
-- entity must not itself be a merge target. Re-point children first.
CREATE FUNCTION spamlog_check_entity_merge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.merged_into_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM entities WHERE id = NEW.merged_into_id AND merged_into_id IS NOT NULL) THEN
      RAISE EXCEPTION 'cannot merge into an entity that is itself merged' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM entities WHERE merged_into_id = NEW.id) THEN
      RAISE EXCEPTION 'entity % has entities merged into it; re-point them first', NEW.id
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER entities_check_merge BEFORE INSERT OR UPDATE OF merged_into_id ON entities
  FOR EACH ROW EXECUTE FUNCTION spamlog_check_entity_merge();

CREATE TABLE entity_aliases (
  id                    uuid PRIMARY KEY,
  entity_id             uuid NOT NULL REFERENCES entities (id),
  alias                 text NOT NULL CHECK (alias <> ''),
  source_observation_id uuid,
  UNIQUE (entity_id, alias)
);

-- ---------------------------------------------------------------------------
-- Evidence: stored bytes (blobs) are separate from each import (evidence).
-- Identical bytes share one blob; every import keeps its own record.

CREATE TABLE blobs (
  sha256                  char(64) PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes              bigint NOT NULL CHECK (size_bytes >= 0),
  state                   blob_state NOT NULL DEFAULT 'received',
  failure_reason          text,
  storage_path            text NOT NULL,
  received_at             timestamptz NOT NULL DEFAULT now(),
  verified_at             timestamptz,
  preserved_at            timestamptz,
  backed_up_at            timestamptz,
  last_integrity_check_at timestamptz,
  revision                integer NOT NULL DEFAULT 1,
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT blobs_failure_reason CHECK ((state = 'failed') = (failure_reason IS NOT NULL))
);

-- sha256 is deliberately not a foreign key: the phone creates the record
-- offline before the server has the bytes.
CREATE TABLE evidence (
  id                uuid PRIMARY KEY,
  sha256            char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes        bigint NOT NULL CHECK (size_bytes >= 0),
  kind              evidence_kind NOT NULL,
  original_filename text,
  mime_type         text,
  source_metadata   jsonb NOT NULL DEFAULT '{}',
  import_source     evidence_import_source NOT NULL,
  imported_at       timestamptz NOT NULL,
  device_id         text,
  provenance_note   text NOT NULL DEFAULT ''
);
CREATE INDEX evidence_sha256_idx ON evidence (sha256);

CREATE TABLE evidence_links (
  id               uuid PRIMARY KEY,
  evidence_id      uuid NOT NULL REFERENCES evidence (id),
  call_id          uuid NOT NULL REFERENCES calls (id),
  UNIQUE (evidence_id, call_id)
);

CREATE TABLE custody_events (
  id          uuid PRIMARY KEY,
  evidence_id uuid REFERENCES evidence (id),
  blob_sha256 char(64) REFERENCES blobs (sha256),
  kind        custody_event_kind NOT NULL,
  actor       text NOT NULL CHECK (actor <> ''),
  detail      jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(evidence_id, blob_sha256) >= 1)
);
CREATE INDEX custody_events_evidence_idx ON custody_events (evidence_id);

-- ---------------------------------------------------------------------------
-- Observations: what was documented. Not a claim that a statement was true.

CREATE TABLE observations (
  id               uuid PRIMARY KEY,
  kind             observation_kind NOT NULL,
  content          text NOT NULL DEFAULT '',
  value            text,
  call_id          uuid NOT NULL REFERENCES calls (id),
  source           record_source NOT NULL,
  evidence_id      uuid REFERENCES evidence (id),
  offset_ms        integer CHECK (offset_ms >= 0),
  observed_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  supersedes_id    uuid UNIQUE REFERENCES observations (id),
  is_retraction    boolean NOT NULL DEFAULT false,
  CONSTRAINT observations_offset_needs_evidence CHECK (offset_ms IS NULL OR evidence_id IS NOT NULL),
  CONSTRAINT observations_retraction_supersedes CHECK (NOT is_retraction OR supersedes_id IS NOT NULL)
);
CREATE INDEX observations_call_idx ON observations (call_id);

-- ---------------------------------------------------------------------------
-- Assertions: proposed relationships and why they are believed.
-- Typed subject columns keep real foreign keys; the object is always an entity.

CREATE TABLE assertions (
  id                      uuid PRIMARY KEY,
  relation                assertion_relation NOT NULL,
  subject_call_id         uuid REFERENCES calls (id),
  subject_phone_number_id uuid REFERENCES phone_numbers (id),
  subject_entity_id       uuid REFERENCES entities (id),
  object_entity_id        uuid NOT NULL REFERENCES entities (id),
  involved_role           involved_role,
  basis                   assertion_basis NOT NULL,
  status                  assertion_status NOT NULL,
  method                  assertion_method NOT NULL DEFAULT 'manual',
  note                    text NOT NULL DEFAULT '',
  created_at              timestamptz NOT NULL DEFAULT now(),
  -- One successor per assertion: corrections form chains, never forks.
  supersedes_id           uuid UNIQUE REFERENCES assertions (id),
  CONSTRAINT assertions_shape CHECK (spamlog_assertion_shape_ok(
    relation::text,
    subject_call_id IS NOT NULL,
    subject_phone_number_id IS NOT NULL,
    subject_entity_id IS NOT NULL,
    involved_role IS NOT NULL
  )),
  CONSTRAINT assertions_status_matches_basis CHECK (spamlog_assertion_status_ok(basis::text, status::text)),
  CONSTRAINT assertions_not_self CHECK (subject_entity_id IS DISTINCT FROM object_entity_id)
);
CREATE INDEX assertions_call_idx ON assertions (subject_call_id);
CREATE INDEX assertions_object_idx ON assertions (object_entity_id);

CREATE TABLE assertion_support (
  id             uuid PRIMARY KEY,
  assertion_id   uuid NOT NULL REFERENCES assertions (id),
  observation_id uuid REFERENCES observations (id),
  evidence_id    uuid REFERENCES evidence (id),
  CONSTRAINT assertion_support_one_source CHECK (num_nonnulls(observation_id, evidence_id) = 1)
);

-- ---------------------------------------------------------------------------
-- Immutability and revision triggers

CREATE TRIGGER observations_immutable BEFORE UPDATE OR DELETE ON observations
  FOR EACH ROW EXECUTE FUNCTION spamlog_forbid_mutation();
CREATE TRIGGER assertions_immutable BEFORE UPDATE OR DELETE ON assertions
  FOR EACH ROW EXECUTE FUNCTION spamlog_forbid_mutation();
CREATE TRIGGER assertion_support_immutable BEFORE UPDATE OR DELETE ON assertion_support
  FOR EACH ROW EXECUTE FUNCTION spamlog_forbid_mutation();
CREATE TRIGGER evidence_immutable BEFORE UPDATE OR DELETE ON evidence
  FOR EACH ROW EXECUTE FUNCTION spamlog_forbid_mutation();
CREATE TRIGGER custody_events_immutable BEFORE UPDATE OR DELETE ON custody_events
  FOR EACH ROW EXECUTE FUNCTION spamlog_forbid_mutation();

CREATE TRIGGER calls_revision BEFORE UPDATE ON calls
  FOR EACH ROW EXECUTE FUNCTION spamlog_bump_revision();
CREATE TRIGGER entities_revision BEFORE UPDATE ON entities
  FOR EACH ROW EXECUTE FUNCTION spamlog_bump_revision();
CREATE TRIGGER blobs_revision BEFORE UPDATE ON blobs
  FOR EACH ROW EXECUTE FUNCTION spamlog_bump_revision();
