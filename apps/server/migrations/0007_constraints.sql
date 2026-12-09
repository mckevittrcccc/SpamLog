-- Rules that keep implicit states consistent.

-- A correction or retraction stays about the same thing as the row it replaces.
CREATE FUNCTION spamlog_observation_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev observations;
BEGIN
  IF NEW.supersedes_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO prev FROM observations WHERE id = NEW.supersedes_id;
  IF FOUND AND (prev.kind IS DISTINCT FROM NEW.kind
      OR prev.call_id IS DISTINCT FROM NEW.call_id) THEN
    RAISE EXCEPTION 'observation % must have the same kind and parent as the observation it supersedes', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER observations_chain BEFORE INSERT OR UPDATE OF supersedes_id ON observations
  FOR EACH ROW EXECUTE FUNCTION spamlog_observation_chain();

-- Relation, basis and object may change (that is what a correction is); the subject may not.
CREATE FUNCTION spamlog_assertion_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev assertions;
BEGIN
  IF NEW.supersedes_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO prev FROM assertions WHERE id = NEW.supersedes_id;
  IF FOUND AND (prev.subject_call_id IS DISTINCT FROM NEW.subject_call_id
      OR prev.subject_phone_number_id IS DISTINCT FROM NEW.subject_phone_number_id
      OR prev.subject_entity_id IS DISTINCT FROM NEW.subject_entity_id) THEN
    RAISE EXCEPTION 'assertion % must have the same subject as the assertion it supersedes', NEW.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER assertions_chain BEFORE INSERT OR UPDATE OF supersedes_id ON assertions
  FOR EACH ROW EXECUTE FUNCTION spamlog_assertion_chain();

-- Revoking a device is permanent; pair again for a new token.
CREATE FUNCTION spamlog_device_revocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'device % is revoked', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER devices_revocation BEFORE UPDATE OF revoked_at ON devices
  FOR EACH ROW EXECUTE FUNCTION spamlog_device_revocation();

-- A pairing code is claimed by exactly one device at one time, or not at all.
ALTER TABLE pairing_codes ADD CONSTRAINT pairing_codes_claim
  CHECK ((claimed_at IS NULL) = (claimed_device_id IS NULL));

-- calls.answered is the only record of a missed call.
SET LOCAL spamlog.purge = 'on';
DELETE FROM assertion_support WHERE observation_id IN
  (SELECT id FROM observations WHERE kind::text = 'call_unanswered');
DELETE FROM observations WHERE kind::text = 'call_unanswered';
RESET spamlog.purge;
