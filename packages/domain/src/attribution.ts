import type { Assertion, Entity } from "./records";

/**
 * Attribution is computed, never stored. These functions take the raw
 * append-only rows and derive the current picture, so a correction anywhere
 * changes every view consistently and history stays intact.
 */

export type AttributionState = "unattributed" | "tentative" | "verified" | "conflicting";

export type CallAttribution = {
  call_id: string;
  state: AttributionState;
  /** Canonical (post-merge) entity IDs currently attributed. */
  entity_ids: string[];
  /** Active assertions that produced this result. */
  assertion_ids: string[];
};

type AssertionLite = Pick<
  Assertion,
  "id" | "relation" | "subject_call_id" | "object_entity_id" | "involved_role" | "status" | "supersedes_id"
>;
type EntityLite = Pick<Entity, "id" | "merged_into_id">;

/** IDs of assertions that a later assertion replaced. */
export function supersededIds(assertions: Iterable<Pick<Assertion, "supersedes_id">>): Set<string> {
  const out = new Set<string>();
  for (const a of assertions) if (a.supersedes_id) out.add(a.supersedes_id);
  return out;
}

/** Follow merge pointers to the surviving entity. Guards against cycles. */
export function canonicalEntityId(id: string, entities: ReadonlyMap<string, EntityLite>): string {
  let current = id;
  const seen = new Set<string>();
  for (;;) {
    const e = entities.get(current);
    if (!e || e.merged_into_id === null) return current;
    if (seen.has(current)) throw new Error(`merge cycle at entity ${current}`);
    seen.add(current);
    current = e.merged_into_id;
  }
}

/**
 * An assertion counts toward "who is responsible for this call" when it is a
 * caller's claim of representation or an explicit `involved` link in the
 * `represented` role. Caller and referred-to roles describe people in the call,
 * not responsibility, so they are excluded.
 */
export function isResponsibilityAssertion(a: AssertionLite): boolean {
  return (
    a.subject_call_id !== null &&
    (a.relation === "caller_claimed_to_represent" ||
      (a.relation === "involved" && a.involved_role === "represented"))
  );
}

export function attributeCalls(
  callIds: Iterable<string>,
  assertions: readonly AssertionLite[],
  entities: ReadonlyMap<string, EntityLite>,
): Map<string, CallAttribution> {
  const superseded = supersededIds(assertions);
  const byCall = new Map<string, AssertionLite[]>();
  for (const a of assertions) {
    if (!isResponsibilityAssertion(a)) continue;
    if (superseded.has(a.id) || a.status === "rejected") continue;
    const list = byCall.get(a.subject_call_id!) ?? [];
    list.push(a);
    byCall.set(a.subject_call_id!, list);
  }

  const out = new Map<string, CallAttribution>();
  for (const callId of callIds) {
    const active = byCall.get(callId) ?? [];
    const entityIds = [...new Set(active.map((a) => canonicalEntityId(a.object_entity_id, entities)))].sort();
    let state: AttributionState;
    if (entityIds.length === 0) state = "unattributed";
    else if (entityIds.length > 1) state = "conflicting";
    else state = active.some((a) => a.status === "verified") ? "verified" : "tentative";
    out.set(callId, {
      call_id: callId,
      state,
      entity_ids: entityIds,
      assertion_ids: active.map((a) => a.id).sort(),
    });
  }
  return out;
}

export type EntityRollup = {
  entity_id: string;
  call_ids: string[];
  verified_calls: number;
  tentative_calls: number;
};

export type ReconciliationSummary = {
  total_calls: number;
  unattributed: string[];
  conflicting: string[];
  /** Entities with two or more non-conflicting attributed calls. */
  recurring: EntityRollup[];
  /** Entities with exactly one non-conflicting attributed call. */
  single_call: EntityRollup[];
  /** Calls whose attribution is tentative or conflicting. */
  needs_review: string[];
};

/** The 50-call question: how do documented calls consolidate into entities? */
export function summarizeReconciliation(attributions: Iterable<CallAttribution>): ReconciliationSummary {
  const rollups = new Map<string, EntityRollup>();
  const unattributed: string[] = [];
  const conflicting: string[] = [];
  const needsReview: string[] = [];
  let total = 0;

  for (const a of attributions) {
    total += 1;
    if (a.state === "unattributed") {
      unattributed.push(a.call_id);
      continue;
    }
    if (a.state === "conflicting") {
      conflicting.push(a.call_id);
      needsReview.push(a.call_id);
      continue;
    }
    if (a.state === "tentative") needsReview.push(a.call_id);
    const entityId = a.entity_ids[0]!;
    const r = rollups.get(entityId) ?? { entity_id: entityId, call_ids: [], verified_calls: 0, tentative_calls: 0 };
    r.call_ids.push(a.call_id);
    if (a.state === "verified") r.verified_calls += 1;
    else r.tentative_calls += 1;
    rollups.set(entityId, r);
  }

  const all = [...rollups.values()].sort(
    (x, y) => y.call_ids.length - x.call_ids.length || x.entity_id.localeCompare(y.entity_id),
  );
  return {
    total_calls: total,
    unattributed,
    conflicting,
    recurring: all.filter((r) => r.call_ids.length >= 2),
    single_call: all.filter((r) => r.call_ids.length === 1),
    needs_review: needsReview,
  };
}
