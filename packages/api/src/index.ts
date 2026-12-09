// HTTP contract for the SpamLog API. Request validation, response
// serialization and the generated OpenAPI document all come from these
// schemas, so changing one changes the others.

import { z } from "zod";
import {
  AnsweredState,
  AssertionBasis,
  AssertionRelation,
  AssertionStatus,
  BlobState,
  CallDirection,
  CallNumberRole,
  CustodyEventKind,
  EntityKind,
  EvidenceKind,
  IntakeStatus,
  InvolvedRole,
  ObservationKind,
  OccurredPrecision,
  PreservationState,
  RecordSource,
  RegistryState,
  TriState,
  Urgency,
  Assertion as AssertionRecord,
  AssertionSupport as AssertionSupportRecord,
  Call as CallRecord,
  CallNumber as CallNumberRecord,
  CustodyEvent as CustodyEventRecord,
  Entity as EntityRecord,
  EntityAlias as EntityAliasRecord,
  Evidence as EvidenceRowRecord,
  EvidenceLink as EvidenceLinkRecord,
  Observation as ObservationRecord,
  PhoneNumber as PhoneNumberRecord,
} from "@spamlog/domain";

export const API_VERSION = "0.1.0";

const Id = z.uuid().describe("UUID chosen by the client (UUIDv7 recommended), so records created offline keep their identity.");
const Timestamp = z.iso.datetime({ offset: true });
const Revision = z.number().int().positive().describe("Bumped on every change. Sent back as the ETag.");

// ---------------------------------------------------------------------------
// Problems (RFC 9457). Clients branch on `type`; `status` mirrors the HTTP code.

export const PROBLEMS = {
  invalid_request: { status: 400, title: "The request is malformed or fails validation" },
  unauthenticated: { status: 401, title: "Missing, unknown or revoked token" },
  not_found: { status: 404, title: "No such resource" },
  id_conflict: { status: 409, title: "This ID already belongs to a different record" },
  stale_revision: { status: 412, title: "The record changed since you read it" },
  invalid_state: { status: 422, title: "The change would leave the record in an invalid state" },
  payload_too_large: { status: 413, title: "The upload is larger than the server accepts" },
  precondition_required: { status: 428, title: "If-Match is required for this request" },
  internal: { status: 500, title: "Unexpected server error" },
} as const;

export type ProblemKind = keyof typeof PROBLEMS;
export const problemType = (kind: ProblemKind) => `urn:spamlog:problem:${kind.replace(/_/g, "-")}`;

export const ProblemIssue = z
  .object({
    path: z.string().describe("Where the problem is, e.g. `body/occurred_at` or `query/limit`."),
    message: z.string(),
  })
  .meta({ id: "ProblemIssue" });

export const Problem = z
  .object({
    type: z.enum(Object.keys(PROBLEMS).map((k) => problemType(k as ProblemKind)) as [string, ...string[]]),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    issues: z.array(ProblemIssue).optional(),
    current: z
      .unknown()
      .optional()
      .describe("With stale-revision: the record as it is now, so the client can merge without another GET."),
  })
  .meta({ id: "Problem", description: "Error body, `application/problem+json`." });
export type Problem = z.infer<typeof Problem>;

// ---------------------------------------------------------------------------
// Shared pieces

export const AttributionState = ["unattributed", "tentative", "verified", "conflicting"] as const;

export const Attribution = z
  .object({
    state: z.enum(AttributionState),
    entity_ids: z.array(z.uuid()).describe("Current companies after following merges. Two or more means conflicting."),
  })
  .meta({ id: "Attribution", description: "Computed from assertions on every read; never stored." });

const Limit = z.coerce.number().int().min(1).max(200).default(50);
const Cursor = z.string().min(1).describe("Opaque value from `next_cursor` of the previous page.");

export const IdParams = z.object({ id: z.uuid() });

export const IfMatchHeaders = z.object({
  "if-match": z.string().optional().describe('The ETag from your last read, e.g. `"3"`. Required.'),
});

// ---------------------------------------------------------------------------
// Calls

export const CallNumberInput = z
  .object({
    role: z.enum(CallNumberRole),
    raw_display: z.string().trim().min(1).max(64).describe("Exactly what was shown or said."),
  })
  .meta({ id: "NewCallNumber" });

export const CallNumber = CallNumberInput.extend({
  e164: z.string().nullable().describe("Normalized number, or null when the display isn't a phone number."),
}).meta({ id: "CallNumber" });

const timeMatchesPrecision = (v: { occurred_at?: string | null; occurred_precision?: string }) =>
  (v.occurred_at === null || v.occurred_at === undefined) === (v.occurred_precision === "unknown" || v.occurred_precision === undefined);

export const Call = z
  .object({
    id: z.uuid(),
    occurred_at: Timestamp.nullable(),
    occurred_precision: z.enum(OccurredPrecision),
    occurred_tz: z.string().nullable(),
    recorded_at: Timestamp.describe("When the call was entered into SpamLog."),
    direction: z.enum(CallDirection),
    answered: z.enum(AnsweredState),
    duration_seconds: z.number().int().nonnegative().nullable(),
    caller_id_presented: z.enum(TriState),
    intake_status: z.enum(IntakeStatus),
    notes: z.string(),
    revision: Revision,
    numbers: z.array(CallNumber),
    attribution: Attribution,
    registry_state: z
      .enum(RegistryState)
      .describe("Where the call falls relative to the earliest Do Not Call registration on record. A date comparison only."),
  })
  .meta({ id: "Call" });
export type Call = z.infer<typeof Call>;

export const CallCreate = z
  .object({
    id: Id,
    occurred_at: Timestamp.nullable().default(null),
    occurred_precision: z.enum(OccurredPrecision).default("unknown"),
    occurred_tz: z.string().min(1).nullable().default(null),
    recorded_at: Timestamp.optional().describe("Defaults to the time the server receives the call."),
    direction: z.enum(CallDirection).default("unknown"),
    answered: z.enum(AnsweredState).default("unknown"),
    duration_seconds: z.number().int().nonnegative().nullable().default(null),
    caller_id_presented: z.enum(TriState).default("unknown"),
    intake_status: z.enum(IntakeStatus).default("complete"),
    notes: z.string().max(20_000).default(""),
    numbers: z.array(CallNumberInput).max(10).default([]),
  })
  .strict()
  .refine(timeMatchesPrecision, {
    path: ["occurred_precision"],
    message: "occurred_at must be set exactly when occurred_precision is not unknown",
  })
  .meta({
    id: "CallCreate",
    description:
      "Creating is idempotent by ID: resending the same body returns the existing call with 200. The same ID with a different body is 409. `occurred_at` must be set exactly when `occurred_precision` is not `unknown`.",
  });
export type CallCreate = z.input<typeof CallCreate>;

export const CallPatch = z
  .object({
    occurred_at: Timestamp.nullable(),
    occurred_precision: z.enum(OccurredPrecision),
    occurred_tz: z.string().min(1).nullable(),
    direction: z.enum(CallDirection),
    answered: z.enum(AnsweredState),
    duration_seconds: z.number().int().nonnegative().nullable(),
    caller_id_presented: z.enum(TriState),
    intake_status: z.enum(IntakeStatus),
    notes: z.string().max(20_000),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "Send at least one field to change." })
  .meta({
    id: "CallPatch",
    description:
      "Fields to change. The result must still satisfy the occurred_at / occurred_precision rule, or the server answers 422.",
  });
export type CallPatch = z.input<typeof CallPatch>;

export const CallListQuery = z
  .object({
    attribution: z.enum(AttributionState).optional(),
    registry_state: z.enum(RegistryState).optional(),
    entity_id: z.uuid().optional().describe("Calls currently attributed to this company."),
    intake_status: z.enum(IntakeStatus).optional(),
    occurred_after: Timestamp.optional().describe("Inclusive. Calls with an unknown time are excluded."),
    occurred_before: Timestamp.optional().describe("Exclusive. Calls with an unknown time are excluded."),
    limit: Limit,
    cursor: Cursor.optional(),
  })
  .strict();

export const CallPage = z
  .object({ items: z.array(Call), next_cursor: z.string().nullable() })
  .meta({ id: "CallPage", description: "Newest first, by occurred_at (or recorded_at when unknown)." });

// ---------------------------------------------------------------------------
// Entities (companies and people)

export const EntityCounts = z
  .object({
    calls: z.number().int().nonnegative(),
    verified: z.number().int().nonnegative(),
    tentative: z.number().int().nonnegative(),
  })
  .meta({ id: "EntityCounts", description: "Calls whose current attribution is this entity alone." });

export const Entity = z
  .object({
    id: z.uuid(),
    kind: z.enum(EntityKind),
    display_name: z.string(),
    provisional: z.boolean(),
    merged_into_id: z.uuid().nullable(),
    notes: z.string(),
    created_at: Timestamp,
    revision: Revision,
    aliases: z.array(z.string()),
    counts: EntityCounts,
  })
  .meta({ id: "Entity" });
export type Entity = z.infer<typeof Entity>;

export const EntityCreate = z
  .object({
    id: Id,
    kind: z.enum(EntityKind),
    display_name: z.string().trim().min(1).max(200),
    provisional: z.boolean().default(true),
    notes: z.string().max(20_000).default(""),
    aliases: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  })
  .strict()
  .meta({ id: "EntityCreate", description: "Idempotent by ID, like creating a call." });
export type EntityCreate = z.input<typeof EntityCreate>;

export const EntityPatch = z
  .object({
    kind: z.enum(EntityKind),
    display_name: z.string().trim().min(1).max(200),
    provisional: z.boolean(),
    notes: z.string().max(20_000),
  })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: "Send at least one field to change." })
  .meta({ id: "EntityPatch" });
export type EntityPatch = z.input<typeof EntityPatch>;

export const EntityListQuery = z
  .object({
    q: z.string().trim().min(1).max(200).optional().describe("Case-insensitive match on name or alias."),
    include_merged: z.stringbool().default(false),
    limit: Limit,
    cursor: Cursor.optional(),
  })
  .strict();

export const EntityPage = z
  .object({ items: z.array(Entity), next_cursor: z.string().nullable() })
  .meta({ id: "EntityPage", description: "Alphabetical by display name." });

// ---------------------------------------------------------------------------

export const Health = z.object({ status: z.literal("ok"), version: z.string() }).meta({ id: "Health" });

// ---------------------------------------------------------------------------
// History under a call (read-only here; written through sync)

export const Observation = z
  .object({
    id: z.uuid(),
    kind: z.enum(ObservationKind),
    content: z.string(),
    value: z.string().nullable(),
    call_id: z.uuid().nullable(),
    source: z.enum(RecordSource),
    evidence_id: z.uuid().nullable(),
    offset_ms: z.number().int().nonnegative().nullable(),
    created_at: Timestamp,
    supersedes_id: z.uuid().nullable(),
    is_retraction: z.boolean(),
    active: z.boolean().describe("False when a later observation replaced or retracted this one."),
  })
  .meta({ id: "Observation", description: "Something documented about a call. Never edited; corrections supersede." });

export const Assertion = z
  .object({
    id: z.uuid(),
    relation: z.enum(AssertionRelation),
    subject_call_id: z.uuid().nullable(),
    subject_phone_number_id: z.uuid().nullable(),
    subject_entity_id: z.uuid().nullable(),
    object_entity_id: z.uuid(),
    involved_role: z.enum(InvolvedRole).nullable(),
    basis: z.enum(AssertionBasis),
    status: z.enum(AssertionStatus),
    note: z.string(),
    created_at: Timestamp,
    supersedes_id: z.uuid().nullable(),
    active: z.boolean().describe("False when superseded or rejected; only active ones count toward attribution."),
  })
  .meta({ id: "Assertion", description: "A proposed link to an entity and why it is believed. Never edited." });

export const EvidenceRecord = z
  .object({
    id: z.uuid(),
    sha256: z.string(),
    size_bytes: z.number().int().nonnegative(),
    kind: z.enum(EvidenceKind),
    original_filename: z.string().nullable(),
    mime_type: z.string().nullable(),
    imported_at: Timestamp,
    device_id: z.string().nullable(),
    preservation: z
      .enum(PreservationState)
      .describe("What the server holds. `awaiting_upload` means the record arrived but the bytes have not."),
  })
  .meta({ id: "Evidence" });

export const EvidenceCreate = z
  .object({
    id: Id,
    sha256: z.string().regex(/^[0-9a-f]{64}$/).describe("Lowercase hex SHA-256 of the file. Upload the bytes to `/blobs/{sha256}`."),
    size_bytes: z.number().int().nonnegative(),
    kind: z.enum(EvidenceKind).default("recording"),
    original_filename: z.string().max(255).nullable().default(null),
    mime_type: z.string().max(255).nullable().default(null),
    imported_at: Timestamp.optional().describe("When the file was imported. Defaults to now."),
  })
  .strict()
  .meta({ id: "EvidenceCreate", description: "A record of a file attached to a call. The bytes are uploaded separately." });

export const Sha256Params = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/).describe("Lowercase hex SHA-256 of the file's bytes."),
});

export const CustodyEntry = z
  .object({
    kind: z.enum(CustodyEventKind),
    actor: z.string(),
    occurred_at: Timestamp,
    detail: z.record(z.string(), z.unknown()),
  })
  .meta({ id: "CustodyEntry" });

export const BlobStatus = z
  .object({
    sha256: z.string(),
    size_bytes: z.number().int().nonnegative(),
    state: z
      .enum(BlobState)
      .describe("`received` → `verified` (hash checked) → `preserved` (stored and read back) → `backed_up` (copied and read back). `failed` says why in `failure_reason`; upload again to retry."),
    failure_reason: z.string().nullable(),
    received_at: Timestamp,
    verified_at: Timestamp.nullable(),
    preserved_at: Timestamp.nullable(),
    backed_up_at: Timestamp.nullable(),
    custody: z.array(CustodyEntry).describe("What happened to these bytes, oldest first."),
  })
  .meta({ id: "Blob", description: "The server's copy of a file, and how far it has been processed." });

export const ObservationCreate = z
  .object({
    id: Id,
    kind: z.enum(ObservationKind),
    value: z.string().max(500).nullable().default(null).describe("The short fact, e.g. the name the caller gave."),
    content: z.string().max(20_000).default("").describe("Longer free text."),
    supersedes_id: z.uuid().nullable().default(null).describe("An observation on this call that this one corrects."),
    is_retraction: z.boolean().default(false).describe("Withdraw `supersedes_id` without replacing it."),
  })
  .strict()
  .meta({ id: "ObservationCreate" });

export const AssertionCreate = z
  .object({
    id: Id,
    object_entity_id: z.uuid().describe("The company."),
    relation: z.enum(AssertionRelation).default("involved"),
    involved_role: z
      .enum(InvolvedRole)
      .nullable()
      .optional()
      .describe("For `involved` only; defaults to `represented` (the company behind the call), which is what counts toward attribution."),
    basis: z.enum(AssertionBasis).describe("Why it's believed. A caller's claim can never be `verified`."),
    status: z.enum(AssertionStatus).optional().describe("Defaults to the only status the basis allows (verified for user_verification)."),
    note: z.string().max(2_000).default(""),
    supersedes_id: z.uuid().nullable().default(null).describe("An assertion about this call that this one replaces."),
  })
  .strict()
  .meta({ id: "AssertionCreate" });

export const ObservationList = z.object({ items: z.array(Observation) }).meta({ id: "ObservationList" });
export const AssertionList = z.object({ items: z.array(Assertion) }).meta({ id: "AssertionList" });
export const EvidenceList = z.object({ items: z.array(EvidenceRecord) }).meta({ id: "EvidenceList" });

// ---------------------------------------------------------------------------
// Patterns

export const FindingQuery = z
  .object({ threshold: z.coerce.number().int().min(2).max(100).default(3).describe("A review preference, not a legal standard.") })
  .strict();

export const Finding = z
  .object({
    rule_id: z.literal("repeat_contact"),
    subject_key: z.string(),
    entity_id: z.uuid(),
    facts: z.array(z.string()).describe("Recorded observations, stated as counts."),
    inferences: z.array(z.string()).describe("Hedged possibilities."),
    support: z.array(z.object({ type: z.enum(["call", "observation", "entity", "evidence"]), id: z.uuid() })),
    uncertainty: z.object({ verified: z.number().int(), tentative: z.number().int() }),
    counts: z
      .object({
        calls: z.number().int(),
        verified: z.number().int(),
        tentative: z.number().int(),
        after_stop_request: z.number().int().nullable().describe("Null when none of the calls has a documented stop request."),
        after_dnc: z.number().int().nullable().describe("Null when no Do Not Call registration is recorded."),
      })
      .describe("The facts as numbers."),
    suggested_action: z.string(),
    urgency: z.enum(Urgency),
  })
  .meta({ id: "Finding", description: "A deterministic pattern in the current records, with the records behind it." });

export const FindingList = z.object({ items: z.array(Finding) }).meta({ id: "FindingList" });

// ---------------------------------------------------------------------------
// Sync: a device pushes its queued local changes in order.

/**
 * What a device may push, one entry per table: the schema each row is checked
 * against, the name it's published under in the spec, the columns an update
 * may change, and the columns that may be relinked while deleting history.
 * The server's sync code and the published spec both read this table.
 */
export const SYNC_ROWS = {
  calls: {
    schema: CallRecord,
    component: "CallRow",
    revisioned: true,
    update: ["occurred_at", "occurred_precision", "occurred_tz", "direction", "answered", "duration_seconds", "caller_id_presented", "intake_status", "notes"],
  },
  phone_numbers: { schema: PhoneNumberRecord, component: "PhoneNumberRow", update: ["label"] },
  call_numbers: { schema: CallNumberRecord, component: "CallNumberRow" },
  entities: {
    schema: EntityRecord,
    component: "EntityRow",
    revisioned: true,
    update: ["kind", "display_name", "provisional", "notes", "merged_into_id"],
  },
  entity_aliases: { schema: EntityAliasRecord, component: "EntityAliasRow" },
  observations: { schema: ObservationRecord, component: "ObservationRow", relink: ["supersedes_id", "evidence_id", "offset_ms"] },
  assertions: { schema: AssertionRecord, component: "AssertionRow", relink: ["supersedes_id"] },
  assertion_support: { schema: AssertionSupportRecord, component: "AssertionSupportRow" },
  evidence: { schema: EvidenceRowRecord, component: "EvidenceRow" },
  evidence_links: { schema: EvidenceLinkRecord, component: "EvidenceLinkRow" },
  custody_events: { schema: CustodyEventRecord, component: "CustodyEventRow" },
} as const satisfies Record<
  string,
  { schema: z.ZodType; component: string; revisioned?: true; update?: readonly string[]; relink?: readonly string[] }
>;

export const SYNC_RECORD_TYPES = Object.keys(SYNC_ROWS) as [keyof typeof SYNC_ROWS, ...(keyof typeof SYNC_ROWS)[]];

// ---------------------------------------------------------------------------
// Developer tools: synthetic data for demonstrating the app.

export const MockDataCreate = z
  .object({ calls: z.number().int().min(1).max(500).describe("How many synthetic calls, spread over the past week.") })
  .strict()
  .meta({ id: "MockDataCreate" });

export const MockDataResult = z
  .object({ calls: z.number().int(), entities: z.number().int() })
  .meta({ id: "MockDataResult", description: "How many calls and companies were added or removed." });
export type MockDataResult = z.infer<typeof MockDataResult>;

/** What a pull can send: every pushable record type, plus Do Not Call registrations. */
export const PULL_RECORD_TYPES = [...SYNC_RECORD_TYPES, "dnc_registrations"] as const;

export const SyncPullQuery = z
  .object({
    after: z.coerce.number().int().nonnegative().default(0).describe("The `cursor` from the previous pull; 0 for everything."),
    limit: z.coerce.number().int().min(1).max(1000).default(500),
  })
  .strict();

export const SyncChange = z
  .object({
    seq: z.number().int(),
    op: z.enum(["upsert", "delete"]),
    record_type: z.enum(PULL_RECORD_TYPES),
    record_id: z.uuid(),
    row: z
      .record(z.string(), z.unknown())
      .nullable()
      .describe(
        "For upsert: the record as it is now, in the shape of the record type's `…Row` schema (e.g. `CallRow`), or null if it has since been deleted (a later delete follows). Rows may also carry columns the server maintains (`updated_at`), and a row that refers to a phone number also carries that number as `<column>_e164`, e.g. `phone_number_e164`.",
      ),
  })
  .meta({ id: "SyncChange" });

export const SyncPull = z
  .object({
    changes: z.array(SyncChange),
    cursor: z.number().int().describe("Pass as `after` next time."),
    more: z.boolean().describe("True when there may be more changes after this page."),
  })
  .meta({ id: "SyncPull" });

export const SyncOp = z
  .object({
    op_id: z.uuid().describe("Unique per change. Resending an op_id the server applied returns `duplicate`."),
    op: z.enum(["insert", "update", "delete"]),
    record_type: z.enum(SYNC_RECORD_TYPES),
    record_id: z.uuid(),
    base_revision: z
      .number()
      .int()
      .positive()
      .nullable()
      .describe("For updates to calls and entities: the revision the change was made against. Null overwrites."),
    payload: z
      .record(z.string(), z.unknown())
      .describe(
        "Insert: the whole row, in the shape of the record type's `…Row` schema (e.g. `CallRow`). Update: only the changed columns, from those that schema's description lists. Delete: ignored. A payload that doesn't fit is reported as that op's `rejected` result, not as a 400 for the whole push.",
      ),
  })
  .meta({ id: "SyncOp" });

export const SyncPush = z
  .object({ ops: z.array(SyncOp).min(1).max(500) })
  .strict()
  .meta({ id: "SyncPush", description: "Ops in the order they happened on the device." });

export const SyncOpResult = z
  .object({
    op_id: z.uuid(),
    status: z.enum(["applied", "duplicate", "conflict", "rejected"]),
    problem: Problem.optional(),
  })
  .meta({ id: "SyncOpResult" });

export const SyncPushResult = z
  .object({
    results: z.array(SyncOpResult).describe("One per attempted op, in order."),
    stopped: z.boolean().describe("True when an op was not applied; the ops after it were not attempted."),
  })
  .meta({ id: "SyncPushResult" });

// ---------------------------------------------------------------------------
// Pairing: an authenticated client issues a short code; a new device trades it for a token.

export const Pairing = z
  .object({
    code: z.string().describe("8 characters, shown as XXXX-XXXX. Single use."),
    expires_at: Timestamp,
    server_urls: z
      .array(z.string())
      .describe("Addresses of this server that a phone on the same network can use. Empty when it listens only on this computer."),
  })
  .meta({ id: "Pairing" });

export const PairingClaim = z
  .object({
    code: z.string().trim().min(8).max(16),
    device_name: z.string().trim().min(1).max(60).describe("Claiming with a name already in use revokes that device's old token."),
  })
  .strict()
  .meta({ id: "PairingClaim" });

export const DeviceToken = z
  .object({ device_id: z.uuid(), token: z.string().describe("Shown once. Send as Authorization: Bearer.") })
  .meta({ id: "DeviceToken" });

export type Observation = z.infer<typeof Observation>;
export type Assertion = z.infer<typeof Assertion>;
export type EvidenceRecord = z.infer<typeof EvidenceRecord>;
export type BlobStatus = z.infer<typeof BlobStatus>;
export type Finding = z.infer<typeof Finding>;
export type Pairing = z.infer<typeof Pairing>;
export type CallPage = z.infer<typeof CallPage>;
export type EntityPage = z.infer<typeof EntityPage>;

// ---------------------------------------------------------------------------
// Do Not Call registrations

export const DncRegistration = z
  .object({
    id: z.uuid(),
    phone_display: z.string().describe("The registered number as shown on the confirmation."),
    registered_at: Timestamp,
    effective_at: Timestamp.describe("registered_at plus the 31-day waiting period."),
    notes: z.string(),
    created_at: Timestamp,
  })
  .meta({ id: "DncRegistration" });
export type DncRegistration = z.infer<typeof DncRegistration>;

export const DncRegistrationCreate = z
  .object({
    id: Id,
    phone_display: z.string().trim().min(1).max(64),
    registered_at: Timestamp.describe("When the registry confirmed it, with your offset, e.g. 2026-11-18T18:13:00-06:00."),
    notes: z.string().max(20_000).default(""),
  })
  .strict()
  .meta({ id: "DncRegistrationCreate", description: "Idempotent by ID. To correct one, delete it and create it again." });
export type DncRegistrationCreate = z.input<typeof DncRegistrationCreate>;

export const DncRegistrationList = z.object({ items: z.array(DncRegistration) }).meta({ id: "DncRegistrationList" });
