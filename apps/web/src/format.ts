import type { Assertion, Call } from "@spamlog/api";

const two = (n: number) => String(n).padStart(2, "0");

/** Local time as YYMMDD-HH:MM, e.g. 261026-14:18. */
export function stamp(iso: string): string {
  const d = new Date(iso);
  return `${two(d.getFullYear() % 100)}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}:${two(d.getMinutes())}`;
}

export function callTime(c: Pick<Call, "occurred_at" | "occurred_precision">): string {
  if (!c.occurred_at) return "Time unknown";
  const s = stamp(c.occurred_at);
  return c.occurred_precision === "approximate" ? `≈ ${s}` : s;
}

/** Calls the Do Not Call registration did not yet cover. */
export const beforeDnc = (c: Pick<Call, "registry_state">) =>
  c.registry_state === "before_registration" || c.registry_state === "waiting_period";

/** +1 numbers as nnn.nnn.nnnn; others as +n.nnn.nnn.nnnn or +nn.nnn.nnn.nnnn. */
export function dotted(e164: string): string {
  const d = e164.replace(/\D/g, "");
  const local = d.slice(-10);
  const grouped = `${local.slice(0, 3)}.${local.slice(3, 6)}.${local.slice(6)}`;
  if (d.length === 11 && d.startsWith("1")) return grouped;
  if (d.length === 11 || d.length === 12) return `+${d.slice(0, -10)}.${grouped}`;
  return e164;
}

/** A typed number: 10 digits are read as +1, 11+ as already including the country code. */
export function dottedRaw(raw: string): string {
  const d = raw.replace(/\D/g, "");
  if (d.length === 10) return dotted(`+1${d}`);
  if (d.length === 11 || d.length === 12) return dotted(`+${d}`);
  return raw;
}

export function phone(n: Call["numbers"][number]): string {
  return n.e164 ? dotted(n.e164) : n.raw_display;
}

export function displayedNumber(c: Call): string {
  const n = c.numbers.find((x) => x.role === "displayed");
  if (n) return phone(n);
  return c.caller_id_presented === "no" ? "No caller ID" : "—";
}

/** "Unanswered", or how long the call lasted as m:ss. */
export function outcome(c: Pick<Call, "answered" | "duration_seconds">): string {
  if (c.answered === "missed") return "Unanswered";
  if (c.duration_seconds === null) return "—";
  return `${Math.floor(c.duration_seconds / 60)}:${String(c.duration_seconds % 60).padStart(2, "0")}`;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const ATTRIBUTION: Record<Call["attribution"]["state"], string> = {
  unattributed: "Unattributed",
  tentative: "Tentative",
  verified: "Verified",
  conflicting: "Conflicting",
};

export const ENTITY_KIND: Record<string, string> = {
  business: "Business",
  call_center: "Call center",
  lead_generator: "Lead generator",
  representative: "Representative",
  other: "Other",
};

export const OBSERVATION: Record<string, string> = {
  claimed_company_name: "Caller said they were",
  claimed_representation: "Caller claimed to represent",
  callback_number_given: "Gave callback number",
  requested_no_further_calls: "Asked them to stop calling",
  statement: "Statement",
  promised_follow_up: "Promised follow-up",
  recording_unavailable: "No recording exists",
  correspondence_sent: "Correspondence sent",
  correspondence_received: "Correspondence received",
  other: "Other",
};

export function basis(a: Assertion): string {
  if (a.status === "rejected") return "Rejected";
  if (a.basis === "caller_statement") return "Caller claimed";
  if (a.basis === "user_suspicion") return "Suspected";
  if (a.basis === "user_verification") return "Verified";
  return "Independent evidence";
}

export const PRESERVATION: Record<string, string> = {
  imported_local: "On phone only",
  awaiting_upload: "Bytes not uploaded",
  uploading: "Uploading",
  server_verified: "Received, hash verified",
  preserved_primary: "Preserved",
  backed_up: "Backed up",
  failed: "Needs attention",
};
