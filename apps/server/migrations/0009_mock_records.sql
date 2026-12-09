-- Records made by the mock-data generator (the web app's Developer buttons and
-- `pnpm seed`), so they can be removed without touching anything else.
CREATE TABLE mock_records (
  record_type text NOT NULL CHECK (record_type IN ('calls', 'entities')),
  record_id   uuid NOT NULL,
  PRIMARY KEY (record_type, record_id)
);
