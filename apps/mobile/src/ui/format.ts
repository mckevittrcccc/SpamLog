import {
  PRESERVATION_LABEL,
  effectivePreservation,
  normalizeDisplayedNumber,
  registryState,
  type Assertion,
  type AttributionState,
  type EntityKind,
  type ObservationKind,
} from "@spamlog/domain";
import type { CallRow, EvidenceRow } from "../data/repo";
import type { BadgeTone } from "./components";

const two = (n: number) => String(n).padStart(2, "0");

/** Local time as YYMMDD-HH:MM, e.g. 261124-16:30 (same as the web app). */
export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  return `${two(d.getFullYear() % 100)}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function formatWhen(c: Pick<CallRow, "occurred_at" | "occurred_precision">): string {
  if (!c.occurred_at || c.occurred_precision === "unknown") return "Time unknown";
  const s = formatTimestamp(c.occurred_at);
  return c.occurred_precision === "approximate" ? `≈ ${s}` : s;
}

/** +1 numbers as nnn.nnn.nnnn; others as +n.nnn.nnn.nnnn or +nn.nnn.nnn.nnnn; anything else as typed. */
export function formatNumber(raw: string): string {
  const n = normalizeDisplayedNumber(raw);
  if (n.kind !== "number") return raw;
  const d = n.e164.replace(/\D/g, "");
  const local = d.slice(-10);
  const grouped = `${local.slice(0, 3)}.${local.slice(3, 6)}.${local.slice(6)}`;
  if (d.length === 11 && d.startsWith("1")) return grouped;
  if (d.length === 11 || d.length === 12) return `+${d.slice(0, -10)}.${grouped}`;
  return n.e164;
}

/** "Unanswered", or how long the call lasted as m:ss. */
export function formatOutcome(c: Pick<CallRow, "answered" | "duration_seconds">): string {
  if (c.answered === "missed") return "Unanswered";
  if (c.duration_seconds === null) return "—";
  return `${Math.floor(c.duration_seconds / 60)}:${two(c.duration_seconds % 60)}`;
}

/** Made before the Do Not Call registration took effect (31 days after registering). */
export function beforeDnc(c: Pick<CallRow, "occurred_at">, registeredAt: string | null): boolean {
  const state = registryState(c.occurred_at, registeredAt);
  return state === "before_registration" || state === "waiting_period";
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const ENTITY_KIND_LABEL: Record<EntityKind, string> = {
  business: "Business",
  call_center: "Call center",
  lead_generator: "Lead generator",
  representative: "Representative",
  other: "Other",
};

export const OBSERVATION_LABEL: Record<ObservationKind, string> = {
  claimed_company_name: "Caller said they were",
  claimed_representation: "Caller claimed to represent",
  callback_number_given: "Gave callback number",
  requested_no_further_calls: "I asked them to stop calling",
  statement: "Statement",
  promised_follow_up: "Promised follow-up",
  recording_unavailable: "No recording exists",
  correspondence_sent: "Correspondence sent",
  correspondence_received: "Correspondence received",
  other: "Other",
};

export const ATTRIBUTION_LABEL: Record<AttributionState, string> = {
  unattributed: "Unattributed",
  tentative: "Tentative",
  verified: "Verified",
  conflicting: "Conflicting",
};

export function assertionLabel(a: Assertion): string {
  if (a.status === "rejected") return "Rejected by me";
  if (a.basis === "caller_statement") return "Caller claimed";
  if (a.basis === "user_suspicion") return "I suspect";
  if (a.basis === "user_verification") return "Verified by me";
  return "Independent evidence";
}

export function preservationOf(e: EvidenceRow) {
  // A file recorded elsewhere has no copy here: only the server's state counts.
  const state = effectivePreservation(e.local_path ? e.local_state : null, e.local_server_state);
  const tone: BadgeTone = state === "failed" ? "danger" : state === "backed_up" ? "good" : "warn";
  return { state, label: PRESERVATION_LABEL[state], tone };
}

export const shortHash = (sha: string) => `${sha.slice(0, 12)}…${sha.slice(-6)}`;
