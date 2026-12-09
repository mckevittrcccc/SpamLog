import {
  defaultStatusForBasis,
  idFrom,
  normalizeDisplayedNumber,
  type AnsweredState,
  type Assertion,
  type AssertionBasis,
  type AssertionSupport,
  type Blob,
  type BlobState,
  type Call,
  type CallNumber,
  type CustodyEvent,
  type Entity,
  type EntityAlias,
  type EntityKind,
  type Evidence,
  type EvidenceLink,
  type Observation,
  type OccurredPrecision,
  type PhoneNumber,
} from "@spamlog/domain";
import { sha256Hex } from "./sha256";
import { createRng, loremOrgName, loremParagraph, loremPersonName, loremSentence, loremWords, type Rng } from "./random";

export type Dataset = {
  calls: Call[];
  phone_numbers: PhoneNumber[];
  call_numbers: CallNumber[];
  entities: Entity[];
  entity_aliases: EntityAlias[];
  blobs: Blob[];
  evidence: Evidence[];
  evidence_links: EvidenceLink[];
  custody_events: CustodyEvent[];
  observations: Observation[];
  assertions: Assertion[];
  assertion_support: AssertionSupport[];
};

/** Insert order that satisfies foreign keys. */
export const TABLE_ORDER: readonly (keyof Dataset)[] = [
  "calls",
  "phone_numbers",
  "call_numbers",
  "entities",
  "entity_aliases",
  "blobs",
  "evidence",
  "evidence_links",
  "custody_events",
  "observations",
  "assertions",
  "assertion_support",
];

export type ScenarioOptions = {
  seed: number;
  /** Calls per recurring entity. The brief's scenario: three entities, 15 calls. */
  recurring: number[];
  /** Entities with exactly one call. */
  singles: number;
  /** Calls with no attribution at all. */
  unresolved: number;
  /** Monday 00:00 local, as UTC ms. */
  weekStartUtcMs: number;
  /** Fixed UTC offset for the generated week, minutes (CDT = -300). */
  utcOffsetMinutes: number;
  tz: string;
};

/**
 * Splits `total` calls the way the 50-call scenario does: about 30% across up
 * to three recurring entities (two calls minimum each), 18% to one-call
 * entities, the rest unresolved.
 */
export function scenarioOfSize(total: number): Pick<ScenarioOptions, "recurring" | "singles" | "unresolved"> {
  if (!Number.isInteger(total) || total < 1) throw new Error(`call count must be a positive integer, got ${total}`);
  const recurringTotal = Math.round(total * 0.3);
  const entities = Math.min(3, Math.floor(recurringTotal / 2));
  const recurring = Array.from({ length: entities }, (_, i) =>
    Math.floor(recurringTotal / entities) + (i < recurringTotal % entities ? 1 : 0),
  );
  const used = recurring.reduce((a, b) => a + b, 0);
  const singles = Math.min(total - used, Math.round(total * 0.18));
  return { recurring, singles, unresolved: total - used - singles };
}

export const DEFAULT_SCENARIO: ScenarioOptions = {
  seed: 50,
  recurring: [5, 5, 5],
  singles: 9,
  unresolved: 26,
  weekStartUtcMs: Date.UTC(2026, 9, 19, 5, 0, 0), // 2026-10-19 00:00 CDT
  utcOffsetMinutes: -300,
  tz: "America/Chicago",
};

/** What the generator promises, so tests and the UI can check against it. */
export type ScenarioTruth = {
  recurringEntityIds: string[];
  singleEntityIds: string[];
  unresolvedCallIds: string[];
  /** Calls whose first assertion was later corrected to another entity. */
  correctedCallIds: string[];
};

const AREA_CODES = ["214", "469", "972", "817", "800", "888", "312", "702"] as const;

type Ctx = {
  rng: Rng;
  opts: ScenarioOptions;
  ds: Dataset;
  clock: number;
  usedNames: Set<string>;
  usedNumbers: Set<string>;
  files: Map<string, Uint8Array>;
};

const iso = (ms: number) => new Date(ms).toISOString();

/** Deterministic UUIDv7 that sorts by `ms`. */
function makeId(ctx: Ctx, ms = ctx.clock): string {
  return idFrom(ms, ctx.rng.bytes(16));
}

function tick(ctx: Ctx, minutes = 1): number {
  ctx.clock += minutes * 60_000;
  return ctx.clock;
}

function uniqueOrgName(ctx: Ctx): string {
  for (;;) {
    const name = loremOrgName(ctx.rng);
    if (!ctx.usedNames.has(name)) {
      ctx.usedNames.add(name);
      return name;
    }
  }
}

/** A fictional 555-01xx number, displayed in one of several common formats. */
function newNumber(ctx: Ctx): { e164: string; display: string } {
  for (;;) {
    const area = ctx.rng.pick(AREA_CODES);
    const line = String(ctx.rng.int(100, 199)).padStart(4, "0");
    const e164 = `+1${area}555${line}`;
    if (ctx.usedNumbers.has(e164)) continue;
    ctx.usedNumbers.add(e164);
    const display = ctx.rng.pick([
      `(${area}) 555-${line}`,
      `${area}-555-${line}`,
      `+1 ${area} 555 ${line}`,
      `1${area}555${line}`,
    ]);
    return { e164, display };
  }
}

function addPhoneNumber(ctx: Ctx, e164: string): PhoneNumber {
  const existing = ctx.ds.phone_numbers.find((p) => p.e164 === e164);
  if (existing) return existing;
  const p: PhoneNumber = { id: makeId(ctx), e164, label: null, created_at: iso(ctx.clock) };
  ctx.ds.phone_numbers.push(p);
  return p;
}

function addEntity(ctx: Ctx, kind: EntityKind, provisional: boolean): Entity {
  const e: Entity = {
    id: makeId(ctx),
    kind,
    display_name: uniqueOrgName(ctx),
    provisional,
    merged_into_id: null,
    notes: ctx.rng.chance(0.5) ? loremSentence(ctx.rng) : "",
    created_at: iso(ctx.clock),
    revision: 1,
  };
  ctx.ds.entities.push(e);
  return e;
}

/** A random time during the week, 08:00–20:59 local. */
function randomCallTime(ctx: Ctx): number {
  const day = ctx.rng.int(0, 6);
  const minuteOfDay = ctx.rng.int(8 * 60, 20 * 60 + 59);
  return ctx.opts.weekStartUtcMs + day * 86_400_000 + minuteOfDay * 60_000;
}

type CallSpec = {
  at: number;
  precision: OccurredPrecision;
  answered: AnsweredState;
  displayed: { e164: string; display: string } | { unparseable: string } | "withheld";
};

function addCall(ctx: Ctx, spec: CallSpec): Call {
  ctx.clock = Math.max(ctx.clock, spec.at) + ctx.rng.int(2, 90) * 60_000; // entered after it happened
  const answered = spec.answered === "answered";
  const c: Call = {
    id: makeId(ctx, spec.at),
    occurred_at: spec.precision === "unknown" ? null : iso(spec.at),
    occurred_precision: spec.precision,
    occurred_tz: spec.precision === "unknown" ? null : ctx.opts.tz,
    recorded_at: iso(ctx.clock),
    direction: "incoming",
    answered: spec.answered,
    duration_seconds: answered ? (ctx.rng.chance(0.85) ? ctx.rng.int(15, 420) : null) : null,
    caller_id_presented: spec.displayed === "withheld" ? "no" : "yes",
    intake_status: "complete",
    notes: ctx.rng.chance(0.7) ? loremParagraph(ctx.rng, ctx.rng.int(1, 3)) : "",
    revision: 1,
  };
  ctx.ds.calls.push(c);

  if (spec.displayed !== "withheld") {
    const raw = "unparseable" in spec.displayed ? spec.displayed.unparseable : spec.displayed.display;
    const n = normalizeDisplayedNumber(raw);
    const phone = n.kind === "number" ? addPhoneNumber(ctx, n.e164) : null;
    ctx.ds.call_numbers.push({
      id: makeId(ctx),
      call_id: c.id,
      phone_number_id: phone?.id ?? null,
      role: "displayed",
      raw_display: raw,
    });
  }
  return c;
}

function addObservation(
  ctx: Ctx,
  callId: string,
  kind: Observation["kind"],
  content: string,
  value: string | null,
  evidence?: { id: string; offsetMs: number },
): Observation {
  const o: Observation = {
    id: makeId(ctx, tick(ctx, 0)),
    kind,
    content,
    value,
    call_id: callId,
    source: "manual",
    evidence_id: evidence?.id ?? null,
    offset_ms: evidence?.offsetMs ?? null,
    observed_at: null,
    created_at: iso(ctx.clock),
    supersedes_id: null,
    is_retraction: false,
  };
  ctx.ds.observations.push(o);
  return o;
}

function addAssertion(
  ctx: Ctx,
  a: Pick<Assertion, "relation" | "object_entity_id"> &
    Partial<Pick<Assertion, "subject_call_id" | "subject_phone_number_id" | "subject_entity_id" | "involved_role" | "supersedes_id" | "status">> & {
      basis: AssertionBasis;
    },
  support: { observation_id?: string; evidence_id?: string }[] = [],
): Assertion {
  const row: Assertion = {
    id: makeId(ctx, tick(ctx)),
    relation: a.relation,
    subject_call_id: a.subject_call_id ?? null,
    subject_phone_number_id: a.subject_phone_number_id ?? null,
    subject_entity_id: a.subject_entity_id ?? null,
    object_entity_id: a.object_entity_id,
    involved_role: a.involved_role ?? null,
    basis: a.basis,
    status: a.status ?? defaultStatusForBasis(a.basis),
    method: "manual",
    note: ctx.rng.chance(0.3) ? loremSentence(ctx.rng) : "",
    created_at: iso(ctx.clock),
    supersedes_id: a.supersedes_id ?? null,
  };
  ctx.ds.assertions.push(row);
  for (const s of support) {
    ctx.ds.assertion_support.push({
      id: makeId(ctx),
      assertion_id: row.id,
      observation_id: s.observation_id ?? null,
      evidence_id: s.evidence_id ?? null,
    });
  }
  return row;
}

const BLOB_STATE_WEIGHTS: readonly BlobState[] = [
  "backed_up", "backed_up", "backed_up", "backed_up", "preserved", "preserved", "verified",
];

/**
 * Attach a fake recording. Bytes are random (not audio); the hash is real.
 * `reuseBytes` imports identical content a second time to exercise dedup.
 */
function addRecording(
  ctx: Ctx,
  callId: string,
  opts: { blob: BlobState | "none"; reuseBytes?: Uint8Array } ,
): { evidence: Evidence; bytes: Uint8Array } {
  const bytes = opts.reuseBytes ?? ctx.rng.bytes(ctx.rng.int(64, 256));
  const sha = sha256Hex(bytes);
  ctx.files.set(sha, bytes);
  const importedAt = tick(ctx);
  const ev: Evidence = {
    id: makeId(ctx, importedAt),
    sha256: sha,
    size_bytes: bytes.length,
    kind: "recording",
    original_filename: `${loremWords(ctx.rng, 1)}_${ctx.rng.int(1000, 9999)}.m4a`,
    mime_type: "audio/mp4",
    source_metadata: { synthetic: true },
    import_source: ctx.rng.chance(0.5) ? "picker" : "share",
    imported_at: iso(importedAt),
    device_id: "synthetic-device",
    provenance_note: "",
  };
  ctx.ds.evidence.push(ev);
  ctx.ds.evidence_links.push({ id: makeId(ctx), evidence_id: ev.id, call_id: callId });
  custody(ctx, { evidence_id: ev.id, blob_sha256: null, kind: "imported", actor: "synthetic-device" });

  if (opts.blob !== "none") {
    const existing = ctx.ds.blobs.find((b) => b.sha256 === sha);
    if (existing) {
      custody(ctx, { evidence_id: ev.id, blob_sha256: sha, kind: "deduplicated", actor: "server" });
    } else {
      const state = opts.blob;
      const t = tick(ctx, 5);
      const reached = (s: BlobState) =>
        state !== "failed" &&
        ["received", "verified", "preserved", "backed_up"].indexOf(state) >=
          ["received", "verified", "preserved", "backed_up"].indexOf(s);
      ctx.ds.blobs.push({
        sha256: sha,
        size_bytes: bytes.length,
        state,
        failure_reason: state === "failed" ? "hash mismatch after upload" : null,
        storage_path: `blobs/sha256/${sha.slice(0, 2)}/${sha.slice(2, 4)}/${sha}`,
        received_at: iso(t),
        verified_at: reached("verified") ? iso(t + 1_000) : null,
        preserved_at: reached("preserved") ? iso(t + 2_000) : null,
        backed_up_at: reached("backed_up") ? iso(t + 86_400_000) : null,
        last_integrity_check_at: null,
        revision: 1,
      });
      custody(ctx, { evidence_id: ev.id, blob_sha256: sha, kind: "upload_completed", actor: "server" });
      if (reached("verified")) custody(ctx, { evidence_id: null, blob_sha256: sha, kind: "server_verified", actor: "server" });
      if (reached("preserved")) custody(ctx, { evidence_id: null, blob_sha256: sha, kind: "preserved", actor: "server" });
      if (reached("backed_up")) custody(ctx, { evidence_id: null, blob_sha256: sha, kind: "backed_up", actor: "backup-job" });
      if (state === "failed") {
        custody(ctx, { evidence_id: null, blob_sha256: sha, kind: "integrity_check_failed", actor: "server" });
      }
    }
  }
  return { evidence: ev, bytes };
}

function custody(ctx: Ctx, e: Omit<CustodyEvent, "id" | "occurred_at" | "detail">): void {
  const at = tick(ctx, 0);
  ctx.ds.custody_events.push({ ...e, id: makeId(ctx, at), detail: {}, occurred_at: iso(at) });
}

/** Builds the 50-call acceptance scenario (or a variant). Same seed → same data. */
/** `files`: the bytes of each recording, by SHA-256. */
export function generateScenario(options: Partial<ScenarioOptions> = {}): {
  dataset: Dataset;
  truth: ScenarioTruth;
  files: Map<string, Uint8Array>;
} {
  const opts = { ...DEFAULT_SCENARIO, ...options };
  const ctx: Ctx = {
    rng: createRng(opts.seed),
    opts,
    clock: opts.weekStartUtcMs,
    usedNames: new Set(),
    usedNumbers: new Set(),
    files: new Map(),
    ds: {
      calls: [], phone_numbers: [], call_numbers: [], entities: [], entity_aliases: [],
      blobs: [], evidence: [], evidence_links: [], custody_events: [], observations: [], assertions: [],
      assertion_support: [],
    },
  };
  const { rng, ds } = ctx;
  const truth: ScenarioTruth = { recurringEntityIds: [], singleEntityIds: [], unresolvedCallIds: [], correctedCallIds: [] };
  let failedBlobUsed = false;
  let dedupDone = false;
  let lastBytes: Uint8Array | null = null;

  const maybeRecording = (callId: string, answered: AnsweredState, p: number) => {
    if (answered !== "answered") return null;
    if (!rng.chance(p)) {
      if (rng.chance(0.3)) addObservation(ctx, callId, "recording_unavailable", "", null);
      return null;
    }
    let blob: BlobState | "none" = rng.chance(0.15) ? "none" : rng.pick(BLOB_STATE_WEIGHTS);
    if (!failedBlobUsed && blob !== "none" && rng.chance(0.2)) {
      blob = "failed";
      failedBlobUsed = true;
    }
    const reuse = !dedupDone && lastBytes && rng.chance(0.25) ? lastBytes : undefined;
    if (reuse) dedupDone = true;
    const { evidence, bytes } = addRecording(ctx, callId, reuse ? { blob: "backed_up", reuseBytes: reuse } : { blob });
    lastBytes = bytes;
    return evidence;
  };

  // --- Recurring entities ---------------------------------------------------
  const recurring = opts.recurring.map((count, i) => {
    const entity = addEntity(ctx, i === 1 ? "call_center" : "business", false);
    const numbers = Array.from({ length: rng.int(2, 3) }, () => newNumber(ctx));
    const alias = `${entity.display_name.split(" ")[0]} ${rng.pick(["Direct", "Benefits", "Support"])}`;
    ds.entity_aliases.push({ id: makeId(ctx), entity_id: entity.id, alias, source_observation_id: null });
    for (const n of numbers) {
      const phone = addPhoneNumber(ctx, n.e164);
      addAssertion(ctx, {
        relation: "used_by",
        subject_phone_number_id: phone.id,
        object_entity_id: entity.id,
        basis: "user_suspicion",
      });
    }
    truth.recurringEntityIds.push(entity.id);
    return { entity, numbers, alias, count };
  });

  for (const [i, r] of recurring.entries()) {
    const times = Array.from({ length: r.count }, () => randomCallTime(ctx)).sort((a, b) => a - b);
    for (const [k, at] of times.entries()) {
      const answered: AnsweredState = k === 0 || rng.chance(0.75) ? "answered" : rng.pick(["missed", "voicemail"] as const);
      const call = addCall(ctx, {
        at,
        precision: rng.chance(0.85) ? "exact" : "approximate",
        answered,
        displayed: rng.pick(r.numbers),
      });
      const rec = maybeRecording(call.id, answered, 0.6);
      if (answered !== "answered") {
        // Unanswered calls are tied by number only, on suspicion.
        addAssertion(ctx, { relation: "involved", involved_role: "represented", subject_call_id: call.id, object_entity_id: r.entity.id, basis: "user_suspicion" });
        continue;
      }
      const claimed = addObservation(
        ctx,
        call.id,
        "claimed_company_name",
        loremSentence(ctx.rng),
        rng.chance(0.3) ? r.alias : r.entity.display_name,
        rec ? { id: rec.id, offsetMs: rng.int(5, 90) * 1000 } : undefined,
      );
      if (i === 0 && k === 0) {
        addObservation(ctx, call.id, "requested_no_further_calls", "", null, rec ? { id: rec.id, offsetMs: rng.int(91, 200) * 1000 } : undefined);
      }
      if (rng.chance(0.25)) addObservation(ctx, call.id, "promised_follow_up", loremSentence(ctx.rng), null);

      if (i === 2 && k === 0) {
        // History case: first linked to the wrong recurring entity, then corrected.
        const wrong = addAssertion(ctx, {
          relation: "involved", involved_role: "represented", subject_call_id: call.id,
          object_entity_id: recurring[0]!.entity.id, basis: "user_suspicion",
        });
        addAssertion(ctx, {
          relation: "involved", involved_role: "represented", subject_call_id: call.id,
          object_entity_id: r.entity.id, basis: "user_suspicion", supersedes_id: wrong.id,
        }, [{ observation_id: claimed.id }]);
        truth.correctedCallIds.push(call.id);
        continue;
      }

      addAssertion(
        ctx,
        { relation: "caller_claimed_to_represent", subject_call_id: call.id, object_entity_id: r.entity.id, basis: "caller_statement" },
        [{ observation_id: claimed.id }, ...(rec ? [{ evidence_id: rec.id }] : [])],
      );
      // Roughly half get the user's explicit verification.
      if (rng.chance(0.5)) {
        addAssertion(ctx, {
          relation: "involved", involved_role: "represented", subject_call_id: call.id,
          object_entity_id: r.entity.id, basis: "user_verification", status: "verified",
        }, [{ observation_id: claimed.id }]);
      }
    }
  }

  // --- Single-call entities -------------------------------------------------
  for (let s = 0; s < opts.singles; s++) {
    const entity = addEntity(ctx, rng.pick(["business", "lead_generator", "other"] as const), true);
    truth.singleEntityIds.push(entity.id);
    const call = addCall(ctx, {
      at: randomCallTime(ctx),
      precision: rng.chance(0.8) ? "exact" : "approximate",
      answered: "answered",
      displayed: newNumber(ctx),
    });
    const rec = maybeRecording(call.id, "answered", 0.4);
    const claimed = addObservation(ctx, call.id, "claimed_company_name", loremSentence(ctx.rng), entity.display_name);
    if (rng.chance(0.4)) {
      const person = loremPersonName(ctx.rng);
      addObservation(ctx, call.id, "statement", loremSentence(ctx.rng), person);
    }
    addAssertion(
      ctx,
      { relation: "caller_claimed_to_represent", subject_call_id: call.id, object_entity_id: entity.id, basis: "caller_statement" },
      [{ observation_id: claimed.id }, ...(rec ? [{ evidence_id: rec.id }] : [])],
    );
  }

  // --- Unresolved calls -----------------------------------------------------
  // A shared claimed name (never linked to an entity) and a shared number make
  // the "unattributed calls sharing characteristics" pattern detectable later.
  const sharedClaim = uniqueOrgName(ctx);
  const sharedNumber = newNumber(ctx);
  for (let u = 0; u < opts.unresolved; u++) {
    const roll = u % 6;
    const answered: AnsweredState = roll === 4 ? "missed" : roll === 5 ? "voicemail" : "answered";
    const displayed: CallSpec["displayed"] =
      roll === 0 ? "withheld"
        : roll === 1 ? { unparseable: rng.pick(["Unknown", "V" + rng.int(10000, 99999), "Private"]) }
          : u < 12 && (roll === 2 || roll === 3) ? sharedNumber
            : newNumber(ctx);
    const precision: OccurredPrecision = u % 9 === 0 ? "unknown" : u % 4 === 0 ? "approximate" : "exact";
    const call = addCall(ctx, { at: randomCallTime(ctx), precision, answered, displayed });
    truth.unresolvedCallIds.push(call.id);
    const rec = maybeRecording(call.id, answered, 0.3);
    if (answered === "answered" && u >= 20) {
      addObservation(ctx, call.id, "claimed_company_name", loremSentence(ctx.rng), sharedClaim,
        rec ? { id: rec.id, offsetMs: rng.int(5, 60) * 1000 } : undefined);
    }
  }

  ds.calls.sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  return { dataset: ds, truth, files: ctx.files };
}
