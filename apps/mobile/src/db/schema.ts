// Local SQLite schema. Record tables mirror the Postgres columns
// (apps/server/migrations/0002_schema.sql) so sync can move rows unchanged.
// Columns prefixed `local_` and the outbox never leave the phone.
// Booleans are 0/1; JSON is text.

import { localUploadMachine, SQLITE_MACHINES, sqliteMachineTriggers, type Machine } from "@spamlog/domain";

export const LOCAL_MIGRATIONS: string[] = [
  `
  CREATE TABLE calls (
    id TEXT PRIMARY KEY NOT NULL,
    occurred_at TEXT,
    occurred_precision TEXT NOT NULL DEFAULT 'unknown',
    occurred_tz TEXT,
    recorded_at TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT 'incoming',
    answered TEXT NOT NULL DEFAULT 'unknown',
    duration_seconds INTEGER,
    caller_id_presented TEXT NOT NULL DEFAULT 'unknown',
    intake_status TEXT NOT NULL DEFAULT 'draft',
    notes TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    local_intake_step INTEGER NOT NULL DEFAULT 0,
    CHECK ((occurred_at IS NULL) = (occurred_precision = 'unknown'))
  );

  CREATE TABLE phone_numbers (
    id TEXT PRIMARY KEY NOT NULL,
    e164 TEXT NOT NULL UNIQUE,
    label TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE call_numbers (
    id TEXT PRIMARY KEY NOT NULL,
    call_id TEXT NOT NULL REFERENCES calls (id),
    phone_number_id TEXT REFERENCES phone_numbers (id),
    role TEXT NOT NULL,
    raw_display TEXT NOT NULL
  );
  CREATE INDEX call_numbers_call ON call_numbers (call_id);

  CREATE TABLE entities (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL,
    display_name TEXT NOT NULL,
    provisional INTEGER NOT NULL DEFAULT 1,
    merged_into_id TEXT REFERENCES entities (id),
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE entity_aliases (
    id TEXT PRIMARY KEY NOT NULL,
    entity_id TEXT NOT NULL REFERENCES entities (id),
    alias TEXT NOT NULL,
    source_observation_id TEXT,
    UNIQUE (entity_id, alias)
  );

  CREATE TABLE evidence (
    id TEXT PRIMARY KEY NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    kind TEXT NOT NULL,
    original_filename TEXT,
    mime_type TEXT,
    source_metadata TEXT NOT NULL DEFAULT '{}',
    import_source TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    device_id TEXT,
    provenance_note TEXT NOT NULL DEFAULT '',
    local_path TEXT,
    local_state TEXT NOT NULL DEFAULT 'imported_local'
  );
  CREATE INDEX evidence_sha ON evidence (sha256);

  CREATE TABLE evidence_links (
    id TEXT PRIMARY KEY NOT NULL,
    evidence_id TEXT NOT NULL REFERENCES evidence (id),
    call_id TEXT REFERENCES calls (id),
    investigation_id TEXT
  );
  CREATE INDEX evidence_links_call ON evidence_links (call_id);

  CREATE TABLE custody_events (
    id TEXT PRIMARY KEY NOT NULL,
    evidence_id TEXT REFERENCES evidence (id),
    blob_sha256 TEXT,
    kind TEXT NOT NULL,
    actor TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    occurred_at TEXT NOT NULL
  );

  CREATE TABLE observations (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    value TEXT,
    call_id TEXT REFERENCES calls (id),
    investigation_id TEXT,
    source TEXT NOT NULL,
    evidence_id TEXT REFERENCES evidence (id),
    offset_ms INTEGER,
    observed_at TEXT,
    created_at TEXT NOT NULL,
    supersedes_id TEXT UNIQUE REFERENCES observations (id),
    is_retraction INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX observations_call ON observations (call_id);

  CREATE TABLE assertions (
    id TEXT PRIMARY KEY NOT NULL,
    relation TEXT NOT NULL,
    subject_call_id TEXT REFERENCES calls (id),
    subject_phone_number_id TEXT REFERENCES phone_numbers (id),
    subject_entity_id TEXT REFERENCES entities (id),
    object_entity_id TEXT NOT NULL REFERENCES entities (id),
    involved_role TEXT,
    basis TEXT NOT NULL,
    status TEXT NOT NULL,
    method TEXT NOT NULL DEFAULT 'manual',
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    supersedes_id TEXT UNIQUE REFERENCES assertions (id)
  );
  CREATE INDEX assertions_call ON assertions (subject_call_id);

  CREATE TABLE assertion_support (
    id TEXT PRIMARY KEY NOT NULL,
    assertion_id TEXT NOT NULL REFERENCES assertions (id),
    observation_id TEXT REFERENCES observations (id),
    evidence_id TEXT REFERENCES evidence (id)
  );

  -- Append-only history rows cannot change on the phone either.
  CREATE TRIGGER observations_immutable BEFORE UPDATE ON observations
    BEGIN SELECT RAISE(ABORT, 'observations are immutable'); END;
  CREATE TRIGGER observations_no_delete BEFORE DELETE ON observations
    BEGIN SELECT RAISE(ABORT, 'observations are immutable'); END;
  CREATE TRIGGER assertions_immutable BEFORE UPDATE ON assertions
    BEGIN SELECT RAISE(ABORT, 'assertions are immutable'); END;
  CREATE TRIGGER assertions_no_delete BEFORE DELETE ON assertions
    BEGIN SELECT RAISE(ABORT, 'assertions are immutable'); END;
  CREATE TRIGGER custody_immutable BEFORE UPDATE ON custody_events
    BEGIN SELECT RAISE(ABORT, 'custody events are immutable'); END;
  CREATE TRIGGER evidence_no_delete BEFORE DELETE ON evidence
    BEGIN SELECT RAISE(ABORT, 'evidence records cannot be deleted here'); END;

  -- Every local change, in order, waiting for the server (M2).
  CREATE TABLE outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    op_id TEXT NOT NULL UNIQUE,
    op TEXT NOT NULL,
    record_type TEXT NOT NULL,
    record_id TEXT NOT NULL,
    base_revision INTEGER,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',
    error TEXT
  );

  CREATE TABLE settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
  `,
  // v2: user-initiated delete. History rows stay immutable except while a row
  // exists in purge_guard, which only the delete functions insert, inside the
  // same transaction as the delete.
  `
  CREATE TABLE purge_guard (id INTEGER PRIMARY KEY CHECK (id = 1));

  CREATE TABLE mock_records (
    record_type TEXT NOT NULL,
    record_id TEXT NOT NULL,
    PRIMARY KEY (record_type, record_id)
  );

  DROP TRIGGER observations_immutable;
  DROP TRIGGER observations_no_delete;
  DROP TRIGGER assertions_immutable;
  DROP TRIGGER assertions_no_delete;
  DROP TRIGGER custody_immutable;
  DROP TRIGGER evidence_no_delete;

  CREATE TRIGGER observations_immutable BEFORE UPDATE ON observations
    WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
    BEGIN SELECT RAISE(ABORT, 'observations are immutable'); END;
  CREATE TRIGGER observations_no_delete BEFORE DELETE ON observations
    WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
    BEGIN SELECT RAISE(ABORT, 'observations are immutable'); END;
  CREATE TRIGGER assertions_immutable BEFORE UPDATE ON assertions
    WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
    BEGIN SELECT RAISE(ABORT, 'assertions are immutable'); END;
  CREATE TRIGGER assertions_no_delete BEFORE DELETE ON assertions
    WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
    BEGIN SELECT RAISE(ABORT, 'assertions are immutable'); END;
  CREATE TRIGGER custody_immutable BEFORE UPDATE ON custody_events
    WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
    BEGIN SELECT RAISE(ABORT, 'custody events are immutable'); END;
  CREATE TRIGGER custody_no_delete BEFORE DELETE ON custody_events
    WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
    BEGIN SELECT RAISE(ABORT, 'custody events are immutable'); END;
  CREATE TRIGGER evidence_no_delete BEFORE DELETE ON evidence
    WHEN NOT EXISTS (SELECT 1 FROM purge_guard)
    BEGIN SELECT RAISE(ABORT, 'evidence records cannot be deleted here'); END;
  `,
  // v3: state machines for the outbox and evidence uploads, and removal of the
  // call_unanswered observation (calls.answered is the only record of it).
  `
  INSERT INTO purge_guard (id) VALUES (1);
  DELETE FROM outbox WHERE record_type = 'observations' AND state <> 'sent'
    AND record_id IN (SELECT id FROM observations WHERE kind = 'call_unanswered');
  DELETE FROM observations WHERE kind = 'call_unanswered';
  DELETE FROM purge_guard;
  ${SQLITE_MACHINES.map(({ table, column, machine }) =>
    sqliteMachineTriggers(table, column, machine as Machine<string>),
  ).join("\n")}
  `,
  // v4: pulling changes from the server. Do Not Call registrations come from
  // the server only. A number the server already had under another ID is kept
  // under the phone's ID, and rows from the server are mapped to it.
  `
  CREATE TABLE dnc_registrations (
    id TEXT PRIMARY KEY NOT NULL,
    phone_display TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
  CREATE TABLE local_number_aliases (
    server_id TEXT PRIMARY KEY NOT NULL,
    local_id TEXT NOT NULL REFERENCES phone_numbers (id) ON DELETE CASCADE
  );
  `,
  // v5: uploading file bytes. local_server_state is the server's blob state, read
  // by polling it; a file the server failed can be sent again.
  `
  ALTER TABLE evidence ADD COLUMN local_server_state TEXT;
  DROP TRIGGER evidence_local_state_valid;
  DROP TRIGGER evidence_local_state_transition;
  ${sqliteMachineTriggers("evidence", "local_state", localUploadMachine as Machine<string>)}
  `,
  // v6: observations and file links always belong to a call; the server
  // dropped the investigation tables these columns pointed at.
  `
  ALTER TABLE observations DROP COLUMN investigation_id;
  ALTER TABLE evidence_links DROP COLUMN investigation_id;
  `,
];
