// Every closed set in SpamLog is declared here once. The SQL enum types are
// generated from these arrays (apps/server/scripts/gen-sql.ts), so the phone,
// server, web app and database cannot drift apart.

export const TriState = ["yes", "no", "unknown"] as const;
export type TriState = (typeof TriState)[number];

/** How precisely the user knows when a call happened. `unknown` ⇔ no timestamp. */
export const OccurredPrecision = ["exact", "approximate", "unknown"] as const;
export type OccurredPrecision = (typeof OccurredPrecision)[number];

export const CallDirection = ["incoming", "outgoing", "unknown"] as const;
export type CallDirection = (typeof CallDirection)[number];

export const AnsweredState = ["answered", "missed", "voicemail", "unknown"] as const;
export type AnsweredState = (typeof AnsweredState)[number];

export const IntakeStatus = ["draft", "complete"] as const;
export type IntakeStatus = (typeof IntakeStatus)[number];

/** Why a number is attached to a call. Displayed caller ID is an observation, not identity. */
export const CallNumberRole = ["displayed", "callback_given", "other"] as const;
export type CallNumberRole = (typeof CallNumberRole)[number];

export const EntityKind = [
  "business",
  "call_center",
  "lead_generator",
  "representative",
  "other",
] as const;
export type EntityKind = (typeof EntityKind)[number];

export const ObservationKind = [
  "claimed_company_name",
  "claimed_representation",
  "callback_number_given",
  "requested_no_further_calls",
  "statement",
  "promised_follow_up",
  "recording_unavailable",
  "correspondence_sent",
  "correspondence_received",
  "other",
] as const;
export type ObservationKind = (typeof ObservationKind)[number];

/** Where a record came from. `machine` content is never treated as verified. */
export const RecordSource = ["manual", "imported", "machine"] as const;
export type RecordSource = (typeof RecordSource)[number];

export const AssertionRelation = [
  "caller_claimed_to_represent",
  "involved",
  "used_by",
  "acts_for",
  "same_as",
] as const;
export type AssertionRelation = (typeof AssertionRelation)[number];

export const InvolvedRole = ["caller", "represented", "referred_to"] as const;
export type InvolvedRole = (typeof InvolvedRole)[number];

/** Why a relationship is believed. Machine suggestions are deliberately absent. */
export const AssertionBasis = [
  "caller_statement",
  "user_suspicion",
  "independent_evidence",
  "user_verification",
] as const;
export type AssertionBasis = (typeof AssertionBasis)[number];

/** Stored status of an assertion row. "Superseded" is derived, never stored. */
export const AssertionStatus = ["unverified", "supported", "verified", "rejected"] as const;
export type AssertionStatus = (typeof AssertionStatus)[number];

/** How the assertion was entered. */
export const AssertionMethod = ["manual", "bulk", "recommendation_accept", "import"] as const;
export type AssertionMethod = (typeof AssertionMethod)[number];

export const EvidenceKind = ["recording", "document", "image", "other"] as const;
export type EvidenceKind = (typeof EvidenceKind)[number];

export const EvidenceImportSource = ["picker", "share", "other"] as const;
export type EvidenceImportSource = (typeof EvidenceImportSource)[number];

/** Phone-side state of one evidence import (preservation states 1–3). */
export const LocalUploadState = [
  "imported_local",
  "awaiting_upload",
  "uploading",
  "uploaded",
  "failed",
] as const;
export type LocalUploadState = (typeof LocalUploadState)[number];

/** Phone outbox: an op waits, is accepted by the server, or is held after a rejection. */
export const OutboxState = ["pending", "sent", "failed"] as const;
export type OutboxState = (typeof OutboxState)[number];

/** Server-side state of stored bytes (preservation states 4–6). */
export const BlobState = ["received", "verified", "preserved", "backed_up", "failed"] as const;
export type BlobState = (typeof BlobState)[number];

/** The six states from the brief, plus failure, as the user sees them. */
export const PreservationState = [
  "imported_local",
  "awaiting_upload",
  "uploading",
  "server_verified",
  "preserved_primary",
  "backed_up",
  "failed",
] as const;
export type PreservationState = (typeof PreservationState)[number];

export const CustodyEventKind = [
  "imported",
  "upload_started",
  "upload_completed",
  "deduplicated",
  "server_verified",
  "preserved",
  "backed_up",
  "integrity_check_passed",
  "integrity_check_failed",
  "exported",
  "deletion_requested",
  "deleted",
] as const;
export type CustodyEventKind = (typeof CustodyEventKind)[number];

export const Urgency = ["preservation", "review", "info"] as const;
export type Urgency = (typeof Urgency)[number];

/** Registry used by the SQL generator: SQL type name → values. */
export const SQL_ENUMS = {
  tri_state: TriState,
  occurred_precision: OccurredPrecision,
  call_direction: CallDirection,
  answered_state: AnsweredState,
  intake_status: IntakeStatus,
  call_number_role: CallNumberRole,
  entity_kind: EntityKind,
  observation_kind: ObservationKind,
  record_source: RecordSource,
  assertion_relation: AssertionRelation,
  involved_role: InvolvedRole,
  assertion_basis: AssertionBasis,
  assertion_status: AssertionStatus,
  assertion_method: AssertionMethod,
  evidence_kind: EvidenceKind,
  evidence_import_source: EvidenceImportSource,
  blob_state: BlobState,
  custody_event_kind: CustodyEventKind,
} as const;
