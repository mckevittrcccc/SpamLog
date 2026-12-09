-- Do Not Call registrations. Calls are tagged against the earliest one when read.
CREATE TABLE dnc_registrations (
  id            uuid PRIMARY KEY,
  phone_display text NOT NULL CHECK (phone_display <> ''),
  registered_at timestamptz NOT NULL,
  notes         text NOT NULL DEFAULT '',
  created_at    timestamptz NOT NULL DEFAULT now()
);
