-- Removes tables nothing in the app reads or writes: investigations and their
-- members, annotations, company contacts, recommendations, tasks, tags,
-- activity and settings. Observations and file links now always belong to a
-- call. Databases created after this change never had these; this brings
-- older ones to the same schema.

CREATE OR REPLACE FUNCTION spamlog_observation_chain() RETURNS trigger LANGUAGE plpgsql AS $$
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

DROP TABLE IF EXISTS
  record_tags, tags, tasks, recommendation_decisions, recommendation_versions, recommendations,
  investigation_members, annotations, entity_contacts, activity, settings, investigations
  CASCADE;

ALTER TABLE observations DROP COLUMN IF EXISTS investigation_id;
ALTER TABLE observations ALTER COLUMN call_id SET NOT NULL;

ALTER TABLE evidence_links DROP COLUMN IF EXISTS investigation_id;
ALTER TABLE evidence_links ALTER COLUMN call_id SET NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'evidence_links_evidence_id_call_id_key') THEN
    ALTER TABLE evidence_links ADD CONSTRAINT evidence_links_evidence_id_call_id_key UNIQUE (evidence_id, call_id);
  END IF;
END $$;

DROP FUNCTION IF EXISTS
  spamlog_annotation_chain(),
  spamlog_tr_investigations_status(),
  spamlog_tr_tasks_status(),
  spamlog_tr_recommendations_decision(),
  spamlog_tr_recommendations_validity(),
  spamlog_investigation_ok(text, text),
  spamlog_task_ok(text, text),
  spamlog_recommendation_decision_ok(text, text),
  spamlog_recommendation_validity_ok(text, text);

DROP TYPE IF EXISTS
  entity_contact_kind, annotation_kind, investigation_status, task_status,
  recommendation_decision, recommendation_validity, urgency;
