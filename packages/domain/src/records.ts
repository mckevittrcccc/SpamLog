import { z } from "zod";
import {
  AnsweredState,
  AssertionBasis,
  AssertionMethod,
  AssertionRelation,
  AssertionStatus,
  BlobState,
  CallDirection,
  CallNumberRole,
  CustodyEventKind,
  EntityKind,
  EvidenceImportSource,
  EvidenceKind,
  IntakeStatus,
  InvolvedRole,
  ObservationKind,
  OccurredPrecision,
  RecordSource,
  TriState,
} from "./enums";
import { assertionProblems, type SubjectKind } from "./assertions";

// Field names match database columns exactly (snake_case) so the same shapes
// move between SQLite on the phone, the API and Postgres without a mapping layer.

const id = z.uuid();
const ts = z.iso.datetime({ offset: true });
const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "lowercase hex SHA-256");

/** Exactly one of the listed keys is non-null. */
function exactlyOne<T extends Record<string, unknown>>(keys: (keyof T & string)[]) {
  return (v: T, ctx: z.RefinementCtx) => {
    const set = keys.filter((k) => v[k] !== null && v[k] !== undefined);
    if (set.length !== 1) {
      ctx.addIssue({ code: "custom", message: `exactly one of ${keys.join(", ")} must be set` });
    }
  };
}

export const Call = z
  .object({
    id,
    occurred_at: ts.nullable(),
    occurred_precision: z.enum(OccurredPrecision),
    occurred_tz: z.string().min(1).nullable(),
    recorded_at: ts,
    direction: z.enum(CallDirection),
    answered: z.enum(AnsweredState),
    duration_seconds: z.number().int().nonnegative().nullable(),
    caller_id_presented: z.enum(TriState),
    intake_status: z.enum(IntakeStatus),
    notes: z.string(),
    revision: z.number().int().positive(),
  })
  .superRefine((v, ctx) => {
    const hasTime = v.occurred_at !== null;
    if (hasTime !== (v.occurred_precision !== "unknown")) {
      ctx.addIssue({
        code: "custom",
        message: "occurred_at is set exactly when occurred_precision is not unknown",
      });
    }
  });
export type Call = z.infer<typeof Call>;

export const PhoneNumber = z.object({
  id,
  e164: z.string().regex(/^\+[1-9]\d{1,14}$/),
  label: z.string().nullable(),
  created_at: ts,
});
export type PhoneNumber = z.infer<typeof PhoneNumber>;

export const CallNumber = z.object({
  id,
  call_id: id,
  phone_number_id: id.nullable(),
  role: z.enum(CallNumberRole),
  raw_display: z.string().min(1),
});
export type CallNumber = z.infer<typeof CallNumber>;

export const Entity = z.object({
  id,
  kind: z.enum(EntityKind),
  display_name: z.string().min(1),
  provisional: z.boolean(),
  merged_into_id: id.nullable(),
  notes: z.string(),
  created_at: ts,
  revision: z.number().int().positive(),
});
export type Entity = z.infer<typeof Entity>;

export const EntityAlias = z.object({
  id,
  entity_id: id,
  alias: z.string().min(1),
  source_observation_id: id.nullable(),
});
export type EntityAlias = z.infer<typeof EntityAlias>;

export const Observation = z
  .object({
    id,
    kind: z.enum(ObservationKind),
    content: z.string(),
    value: z.string().nullable(),
    call_id: id,
    source: z.enum(RecordSource),
    evidence_id: id.nullable(),
    offset_ms: z.number().int().nonnegative().nullable(),
    observed_at: ts.nullable(),
    created_at: ts,
    supersedes_id: id.nullable(),
    is_retraction: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (v.offset_ms !== null && v.evidence_id === null) {
      ctx.addIssue({ code: "custom", message: "offset_ms needs evidence_id" });
    }
    if (v.is_retraction && v.supersedes_id === null) {
      ctx.addIssue({ code: "custom", message: "a retraction must supersede an observation" });
    }
  });
export type Observation = z.infer<typeof Observation>;

export const Assertion = z
  .object({
    id,
    relation: z.enum(AssertionRelation),
    subject_call_id: id.nullable(),
    subject_phone_number_id: id.nullable(),
    subject_entity_id: id.nullable(),
    object_entity_id: id,
    involved_role: z.enum(InvolvedRole).nullable(),
    basis: z.enum(AssertionBasis),
    status: z.enum(AssertionStatus),
    method: z.enum(AssertionMethod),
    note: z.string(),
    created_at: ts,
    supersedes_id: id.nullable(),
  })
  .superRefine(exactlyOne(["subject_call_id", "subject_phone_number_id", "subject_entity_id"]))
  .superRefine((v, ctx) => {
    const subject = assertionSubject(v);
    if (!subject) return; // reported by exactlyOne
    for (const message of assertionProblems({
      relation: v.relation,
      subjectKind: subject.kind,
      subjectId: subject.id,
      objectEntityId: v.object_entity_id,
      involvedRole: v.involved_role,
      basis: v.basis,
      status: v.status,
    })) {
      ctx.addIssue({ code: "custom", message });
    }
  });
export type Assertion = z.infer<typeof Assertion>;

export function assertionSubject(
  a: Pick<Assertion, "subject_call_id" | "subject_phone_number_id" | "subject_entity_id">,
): { kind: SubjectKind; id: string } | null {
  if (a.subject_call_id) return { kind: "call", id: a.subject_call_id };
  if (a.subject_phone_number_id) return { kind: "phone_number", id: a.subject_phone_number_id };
  if (a.subject_entity_id) return { kind: "entity", id: a.subject_entity_id };
  return null;
}

export const AssertionSupport = z
  .object({
    id,
    assertion_id: id,
    observation_id: id.nullable(),
    evidence_id: id.nullable(),
  })
  .superRefine(exactlyOne(["observation_id", "evidence_id"]));
export type AssertionSupport = z.infer<typeof AssertionSupport>;

export const Blob = z
  .object({
    sha256,
    size_bytes: z.number().int().nonnegative(),
    state: z.enum(BlobState),
    failure_reason: z.string().nullable(),
    storage_path: z.string().min(1),
    received_at: ts,
    verified_at: ts.nullable(),
    preserved_at: ts.nullable(),
    backed_up_at: ts.nullable(),
    last_integrity_check_at: ts.nullable(),
    revision: z.number().int().positive(),
  })
  .superRefine((v, ctx) => {
    if ((v.state === "failed") !== (v.failure_reason !== null)) {
      ctx.addIssue({ code: "custom", message: "failure_reason is set exactly when state is failed" });
    }
  });
export type Blob = z.infer<typeof Blob>;

export const Evidence = z.object({
  id,
  sha256,
  size_bytes: z.number().int().nonnegative(),
  kind: z.enum(EvidenceKind),
  original_filename: z.string().nullable(),
  mime_type: z.string().nullable(),
  source_metadata: z.record(z.string(), z.unknown()),
  import_source: z.enum(EvidenceImportSource),
  imported_at: ts,
  device_id: z.string().nullable(),
  provenance_note: z.string(),
});
export type Evidence = z.infer<typeof Evidence>;

export const EvidenceLink = z.object({
  id,
  evidence_id: id,
  call_id: id,
});
export type EvidenceLink = z.infer<typeof EvidenceLink>;

export const CustodyEvent = z
  .object({
    id,
    evidence_id: id.nullable(),
    blob_sha256: sha256.nullable(),
    kind: z.enum(CustodyEventKind),
    actor: z.string().min(1),
    detail: z.record(z.string(), z.unknown()),
    occurred_at: ts,
  })
  .superRefine((v, ctx) => {
    if (v.evidence_id === null && v.blob_sha256 === null) {
      ctx.addIssue({ code: "custom", message: "a custody event needs evidence_id or blob_sha256" });
    }
  });
export type CustodyEvent = z.infer<typeof CustodyEvent>;
