import { describe, expect, it } from "vitest";
import { attributeCalls, findRepeatContact, newId, type Assertion } from "../src/index";
import { generateScenario } from "../../synth/src/index";

const FORBIDDEN = /violat|liab|illegal|unlawful|damages|settle|lawsuit|sue\b|guilty|fraud/i;

function claim(callId: string, entityId: string, verified = false): Assertion {
  return {
    id: newId(),
    relation: verified ? "involved" : "caller_claimed_to_represent",
    subject_call_id: callId,
    subject_phone_number_id: null,
    subject_entity_id: null,
    object_entity_id: entityId,
    involved_role: verified ? "represented" : null,
    basis: verified ? "user_verification" : "caller_statement",
    status: verified ? "verified" : "unverified",
    method: "manual",
    note: "",
    created_at: "2026-10-20T00:00:00.000Z",
    supersedes_id: null,
  };
}

describe("repeat contact rule", () => {
  const entity = newId();
  const calls = [1, 2, 3, 4].map((d) => ({ id: newId(), occurred_at: `2026-10-0${d}T15:00:00.000Z` }));
  type Obs = { id: string; kind: string; call_id: string; supersedes_id: string | null; is_retraction: boolean };
  const dnc: Obs = { id: newId(), kind: "requested_no_further_calls", call_id: calls[1]!.id, supersedes_id: null, is_retraction: false };

  const run = (assertions: Assertion[], observations: Obs[] = [dnc], threshold = 3) =>
    findRepeatContact({
      calls,
      attributions: attributeCalls(calls.map((c) => c.id), assertions, new Map()),
      observations,
      threshold,
    });

  it("fires at the threshold and not below it", () => {
    expect(run(calls.slice(0, 2).map((c) => claim(c.id, entity)))).toEqual([]);
    expect(run(calls.slice(0, 3).map((c) => claim(c.id, entity)))).toHaveLength(1);
  });

  it("counts calls after the first documented do-not-call request and cites it", () => {
    const [f] = run(calls.map((c, i) => claim(c.id, entity, i < 2)));
    expect(f?.uncertainty).toEqual({ verified: 2, tentative: 2 });
    expect(f?.facts).toContain("2 calls dated after a documented request not to call again.");
    expect(f?.counts).toEqual({ calls: 4, verified: 2, tentative: 2, after_stop_request: 2, after_dnc: null });
    expect(f?.support).toContainEqual({ type: "observation", id: dnc.id });
    expect(f?.inferences[0]).toMatch(/may not/);
  });

  it("ignores a retracted do-not-call observation", () => {
    const retraction = { id: newId(), kind: "requested_no_further_calls", call_id: calls[1]!.id, supersedes_id: dnc.id, is_retraction: true };
    const [f] = run(calls.map((c) => claim(c.id, entity)), [dnc, retraction]);
    expect(f?.facts.some((t) => t.includes("request not to call"))).toBe(false);
    expect(f?.counts.after_stop_request).toBeNull();
  });

  it("drops out when reassignment takes the entity below threshold", () => {
    const list = calls.slice(0, 3).map((c) => claim(c.id, entity));
    const moved: Assertion = { ...claim(calls[0]!.id, newId()), supersedes_id: list[0]!.id };
    expect(run([...list, moved])).toEqual([]);
  });

  it("produces the synthetic scenario's three clusters with no legal wording", () => {
    const { dataset, truth } = generateScenario();
    const findings = findRepeatContact({
      calls: dataset.calls,
      attributions: attributeCalls(
        dataset.calls.map((c) => c.id),
        dataset.assertions,
        new Map(dataset.entities.map((e) => [e.id, e])),
      ),
      observations: dataset.observations,
      threshold: 3,
    });
    expect(findings.map((f) => f.entity_id).sort()).toEqual([...truth.recurringEntityIds].sort());
    for (const f of findings) {
      for (const text of [...f.facts, ...f.inferences, f.suggested_action]) expect(text).not.toMatch(FORBIDDEN);
    }
  });
});
