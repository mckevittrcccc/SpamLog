import { describe, expect, it } from "vitest";
import * as domain from "@spamlog/domain";
import { attributeCalls, effectivePreservation, summarizeReconciliation } from "@spamlog/domain";
import { generateScenario, scenarioOfSize, TABLE_ORDER } from "../src/index.js";

const SCHEMA_BY_TABLE: Record<string, { safeParse(v: unknown): { success: boolean; error?: unknown } }> = {
  calls: domain.Call,
  phone_numbers: domain.PhoneNumber,
  call_numbers: domain.CallNumber,
  entities: domain.Entity,
  entity_aliases: domain.EntityAlias,
  blobs: domain.Blob,
  evidence: domain.Evidence,
  evidence_links: domain.EvidenceLink,
  custody_events: domain.CustodyEvent,
  observations: domain.Observation,
  assertions: domain.Assertion,
  assertion_support: domain.AssertionSupport,
};

describe("synthetic 50-call scenario", () => {
  const { dataset, truth } = generateScenario();
  const entities = new Map(dataset.entities.map((e) => [e.id, e]));
  const attributions = attributeCalls(
    dataset.calls.map((c) => c.id),
    dataset.assertions,
    entities,
  );
  const summary = summarizeReconciliation(attributions.values());

  it("is deterministic for a seed and varies across seeds", () => {
    expect(generateScenario()).toEqual(generateScenario());
    expect(generateScenario({ seed: 7 }).dataset.calls[0]?.id).not.toBe(dataset.calls[0]?.id);
  });

  it("every row passes its domain schema", () => {
    for (const table of TABLE_ORDER) {
      for (const row of dataset[table]) {
        const result = SCHEMA_BY_TABLE[table]!.safeParse(row);
        if (!result.success) throw new Error(`${table}: ${JSON.stringify(result.error)}`);
      }
    }
  });

  it("matches the brief: 15 calls in 3 recurring entities, 9 single-call, 26 unresolved", () => {
    expect(summary.total_calls).toBe(50);
    expect(summary.recurring.map((r) => r.call_ids.length)).toEqual([5, 5, 5]);
    expect(summary.recurring.map((r) => r.entity_id).sort()).toEqual([...truth.recurringEntityIds].sort());
    expect(summary.single_call).toHaveLength(9);
    expect(summary.single_call.map((r) => r.entity_id).sort()).toEqual([...truth.singleEntityIds].sort());
    expect(summary.unattributed.sort()).toEqual([...truth.unresolvedCallIds].sort());
    expect(summary.conflicting).toEqual([]);
  });

  it("mixes verified and tentative attributions so review states are exercised", () => {
    const verified = summary.recurring.reduce((n, r) => n + r.verified_calls, 0);
    const tentative = summary.recurring.reduce((n, r) => n + r.tentative_calls, 0);
    expect(verified).toBeGreaterThan(0);
    expect(tentative).toBeGreaterThan(0);
    expect(summary.needs_review.length).toBe(tentative + summary.single_call.length);
  });

  it("keeps the corrected attribution's history", () => {
    expect(truth.correctedCallIds).toHaveLength(1);
    const callId = truth.correctedCallIds[0]!;
    const rows = dataset.assertions.filter((a) => a.subject_call_id === callId);
    expect(rows).toHaveLength(2);
    expect(rows.some((a) => a.supersedes_id !== null)).toBe(true);
    expect(attributions.get(callId)?.entity_ids).toEqual([truth.recurringEntityIds[2]]);
  });

  it("covers missing-data states", () => {
    const calls = dataset.calls;
    expect(calls.some((c) => c.occurred_precision === "unknown" && c.occurred_at === null)).toBe(true);
    expect(calls.some((c) => c.occurred_precision === "approximate")).toBe(true);
    expect(calls.some((c) => c.caller_id_presented === "no")).toBe(true);
    expect(dataset.call_numbers.some((n) => n.phone_number_id === null)).toBe(true);
    expect(dataset.observations.some((o) => o.kind === "recording_unavailable")).toBe(true);
    expect(dataset.observations.some((o) => o.kind === "requested_no_further_calls")).toBe(true);
    const withRecording = new Set(dataset.evidence_links.map((l) => l.call_id));
    expect(calls.some((c) => c.answered === "answered" && !withRecording.has(c.id))).toBe(true);
  });

  it("covers every preservation outcome, including dedup and failure", () => {
    const blobs = new Map(dataset.blobs.map((b) => [b.sha256, b]));
    const states = new Set(dataset.evidence.map((e) => effectivePreservation(null, blobs.get(e.sha256)?.state ?? null)));
    for (const s of ["awaiting_upload", "server_verified", "preserved_primary", "backed_up", "failed"] as const) {
      expect(states, s).toContain(s);
    }
    expect(dataset.evidence.length).toBeGreaterThan(new Set(dataset.evidence.map((e) => e.sha256)).size);
    expect(dataset.custody_events.some((e) => e.kind === "deduplicated")).toBe(true);
  });

  it("recurring entities use more than one number, and unresolved calls share one", () => {
    const usedBy = dataset.assertions.filter((a) => a.relation === "used_by");
    for (const id of truth.recurringEntityIds) {
      expect(usedBy.filter((a) => a.object_entity_id === id).length).toBeGreaterThanOrEqual(2);
    }
    const unresolved = new Set(truth.unresolvedCallIds);
    const counts = new Map<string, number>();
    for (const n of dataset.call_numbers) {
      if (unresolved.has(n.call_id) && n.phone_number_id) {
        counts.set(n.phone_number_id, (counts.get(n.phone_number_id) ?? 0) + 1);
      }
    }
    expect(Math.max(...counts.values())).toBeGreaterThanOrEqual(3);
  });
});

describe("sha256Hex", () => {
  it("matches node:crypto", async () => {
    const { createHash } = await import("node:crypto");
    const { sha256Hex, createRng } = await import("../src/index");
    const rng = createRng(1);
    for (const n of [0, 1, 55, 56, 63, 64, 65, 127, 128, 1000]) {
      const bytes = rng.bytes(n);
      expect(sha256Hex(bytes)).toBe(createHash("sha256").update(bytes).digest("hex"));
    }
  });
});

describe("scenarioOfSize", () => {
  it("reproduces the 50-call split and scales", () => {
    expect(scenarioOfSize(50)).toEqual({ recurring: [5, 5, 5], singles: 9, unresolved: 26 });
    for (const n of [1, 2, 5, 7, 13, 60, 500]) {
      const split = scenarioOfSize(n);
      expect(split.recurring.reduce((a, b) => a + b, 0) + split.singles + split.unresolved).toBe(n);
      for (const r of split.recurring) expect(r).toBeGreaterThanOrEqual(2);
      const { dataset } = generateScenario({ seed: n, ...split });
      expect(dataset.calls).toHaveLength(n);
    }
  });
});
