import { describe, expect, it } from "vitest";
import {
  Assertion,
  Call,
  Observation,
  assertionProblems,
  attributeCalls,
  blobMachine,
  canTransition,
  canonicalEntityId,
  defaultStatusForBasis,
  effectivePreservation,
  isAtRisk,
  localUploadMachine,
  outboxMachine,
  newId,
  normalizeDisplayedNumber,
  summarizeReconciliation,
  type Entity,
} from "../src/index.js";

const ts = "2026-10-20T15:04:00.000Z";

function assertion(over: Partial<Assertion>): Assertion {
  return {
    id: newId(),
    relation: "caller_claimed_to_represent",
    subject_call_id: null,
    subject_phone_number_id: null,
    subject_entity_id: null,
    object_entity_id: newId(),
    involved_role: null,
    basis: "caller_statement",
    status: "unverified",
    method: "manual",
    note: "",
    created_at: ts,
    supersedes_id: null,
    ...over,
  };
}

const ents = (...list: Pick<Entity, "id" | "merged_into_id">[]) => new Map(list.map((e) => [e.id, e]));

describe("phone normalization", () => {
  it("normalizes common US formats to the same E.164", () => {
    const forms = ["(214) 555-0142", "214-555-0142", "+1 214 555 0142", "12145550142"];
    const out = forms.map((f) => normalizeDisplayedNumber(f));
    for (const n of out) expect(n).toMatchObject({ kind: "number", e164: "+12145550142" });
  });

  it("keeps non-numbers raw instead of inventing a number", () => {
    expect(normalizeDisplayedNumber("Unknown")).toEqual({ kind: "unparseable", raw: "Unknown" });
    expect(normalizeDisplayedNumber("V12345").kind).toBe("unparseable");
  });
});

describe("state machines", () => {
  it("blob cannot skip verification or claim backup early", () => {
    expect(canTransition(blobMachine, "received", "preserved")).toBe(false);
    expect(canTransition(blobMachine, "received", "backed_up")).toBe(false);
    expect(canTransition(blobMachine, "verified", "backed_up")).toBe(false);
    expect(canTransition(blobMachine, "preserved", "backed_up")).toBe(true);
    expect(canTransition(blobMachine, "backed_up", "failed")).toBe(true);
    expect(canTransition(blobMachine, "failed", "preserved")).toBe(false);
  });

  it("local uploads can retry from failure and dedup past the transfer", () => {
    expect(canTransition(localUploadMachine, "failed", "awaiting_upload")).toBe(true);
    expect(canTransition(localUploadMachine, "awaiting_upload", "uploaded")).toBe(true);
    expect(canTransition(localUploadMachine, "uploaded", "failed")).toBe(false);
    expect(canTransition(outboxMachine, "failed", "pending")).toBe(true);
    expect(canTransition(outboxMachine, "sent", "pending")).toBe(false);
  });
});

describe("preservation", () => {
  it("never reports backed up from the phone's view alone", () => {
    expect(effectivePreservation("uploaded", null)).toBe("uploading");
    expect(effectivePreservation("uploaded", "received")).toBe("uploading");
    expect(effectivePreservation("uploaded", "preserved")).toBe("preserved_primary");
    expect(effectivePreservation(null, "backed_up")).toBe("backed_up");
  });

  it("server failure wins over a successful phone upload", () => {
    expect(effectivePreservation("uploaded", "failed")).toBe("failed");
  });

  it("flags everything short of primary storage as at risk", () => {
    expect(isAtRisk("server_verified")).toBe(true);
    expect(isAtRisk("preserved_primary")).toBe(false);
  });
});

describe("assertion rules", () => {
  it("status follows basis", () => {
    expect(defaultStatusForBasis("caller_statement")).toBe("unverified");
    expect(defaultStatusForBasis("independent_evidence")).toBe("supported");
    expect(defaultStatusForBasis("user_verification")).toBe("verified");
  });

  it("a caller's claim cannot be marked verified", () => {
    const problems = assertionProblems({
      relation: "caller_claimed_to_represent",
      subjectKind: "call",
      subjectId: newId(),
      objectEntityId: newId(),
      involvedRole: null,
      basis: "caller_statement",
      status: "verified",
    });
    expect(problems).toContain("basis caller_statement cannot carry status verified");
  });

  it("zod rejects wrong subject kinds, missing roles and two subjects", () => {
    const callId = newId();
    expect(Assertion.safeParse(assertion({ subject_call_id: callId })).success).toBe(true);
    expect(Assertion.safeParse(assertion({ relation: "used_by", subject_call_id: callId })).success).toBe(false);
    expect(Assertion.safeParse(assertion({ relation: "involved", subject_call_id: callId })).success).toBe(false);
    expect(
      Assertion.safeParse(assertion({ subject_call_id: callId, subject_phone_number_id: newId() })).success,
    ).toBe(false);
    const e = newId();
    expect(
      Assertion.safeParse(assertion({ relation: "same_as", subject_entity_id: e, object_entity_id: e })).success,
    ).toBe(false);
  });
});

describe("record validation", () => {
  const call: Call = {
    id: newId(),
    occurred_at: null,
    occurred_precision: "unknown",
    occurred_tz: null,
    recorded_at: ts,
    direction: "incoming",
    answered: "unknown",
    duration_seconds: null,
    caller_id_presented: "unknown",
    intake_status: "draft",
    notes: "",
    revision: 1,
  };

  it("accepts a call with nothing known", () => {
    expect(Call.safeParse(call).success).toBe(true);
  });

  it("rejects a timestamp marked unknown", () => {
    expect(Call.safeParse({ ...call, occurred_at: ts }).success).toBe(false);
    expect(Call.safeParse({ ...call, occurred_precision: "exact" }).success).toBe(false);
  });

  it("observations need a call and offsets need evidence", () => {
    const base: Observation = {
      id: newId(), kind: "statement", content: "", value: null, call_id: call.id,
      source: "manual", evidence_id: null, offset_ms: null, observed_at: null, created_at: ts,
      supersedes_id: null, is_retraction: false,
    };
    expect(Observation.safeParse(base).success).toBe(true);
    expect(Observation.safeParse({ ...base, call_id: null }).success).toBe(false);
    expect(Observation.safeParse({ ...base, offset_ms: 5000 }).success).toBe(false);
  });
});

describe("attribution", () => {
  const callA = newId();
  const x = newId();
  const y = newId();

  it("a call with no assertions is unattributed", () => {
    const r = attributeCalls([callA], [], ents());
    expect(r.get(callA)?.state).toBe("unattributed");
  });

  it("a caller's claim alone is tentative; the user's verification makes it verified", () => {
    const claim = assertion({ subject_call_id: callA, object_entity_id: x });
    expect(attributeCalls([callA], [claim], ents()).get(callA)?.state).toBe("tentative");
    const verify = assertion({
      relation: "involved", involved_role: "represented", subject_call_id: callA, object_entity_id: x,
      basis: "user_verification", status: "verified",
    });
    expect(attributeCalls([callA], [claim, verify], ents()).get(callA)?.state).toBe("verified");
  });

  it("two different entities stay conflicting until one is rejected", () => {
    const toX = assertion({ subject_call_id: callA, object_entity_id: x });
    const toY = assertion({
      relation: "involved", involved_role: "represented", subject_call_id: callA, object_entity_id: y,
      basis: "user_suspicion",
    });
    expect(attributeCalls([callA], [toX, toY], ents()).get(callA)?.state).toBe("conflicting");
    const reject = assertion({
      subject_call_id: callA, object_entity_id: x, basis: "user_verification", status: "rejected", supersedes_id: toX.id,
    });
    const r = attributeCalls([callA], [toX, toY, reject], ents()).get(callA);
    expect(r).toMatchObject({ state: "tentative", entity_ids: [y] });
  });

  it("superseded assertions stop counting but remain in the input", () => {
    const wrong = assertion({ subject_call_id: callA, object_entity_id: x, basis: "caller_statement" });
    const fixed = assertion({ subject_call_id: callA, object_entity_id: y, supersedes_id: wrong.id });
    const r = attributeCalls([callA], [wrong, fixed], ents()).get(callA);
    expect(r).toMatchObject({ state: "tentative", entity_ids: [y], assertion_ids: [fixed.id] });
  });

  it("merged entities resolve to the survivor, so a merge removes a conflict", () => {
    const toX = assertion({ subject_call_id: callA, object_entity_id: x });
    const toY = assertion({ subject_call_id: callA, object_entity_id: y });
    const merged = ents({ id: x, merged_into_id: null }, { id: y, merged_into_id: x });
    expect(canonicalEntityId(y, merged)).toBe(x);
    expect(attributeCalls([callA], [toX, toY], merged).get(callA)).toMatchObject({ state: "tentative", entity_ids: [x] });
  });

  it("caller-role involvement does not attribute responsibility", () => {
    const rep = assertion({
      relation: "involved", involved_role: "caller", subject_call_id: callA, object_entity_id: x, basis: "user_suspicion",
    });
    expect(attributeCalls([callA], [rep], ents()).get(callA)?.state).toBe("unattributed");
  });

  it("summary separates one entity with many calls from many entities with one", () => {
    const calls = Array.from({ length: 6 }, () => newId());
    const big = newId();
    const list = [
      ...calls.slice(0, 3).map((c) => assertion({ subject_call_id: c, object_entity_id: big })),
      ...calls.slice(3, 5).map((c) => assertion({ subject_call_id: c, object_entity_id: newId() })),
    ];
    const s = summarizeReconciliation(attributeCalls(calls, list, ents()).values());
    expect(s.recurring).toHaveLength(1);
    expect(s.recurring[0]?.call_ids).toHaveLength(3);
    expect(s.single_call).toHaveLength(2);
    expect(s.unattributed).toEqual([calls[5]]);
    expect(s.needs_review).toHaveLength(5);
  });
});

describe("Do Not Call registry", async () => {
  const { effectiveAt, governingRegistration, registryState } = await import("../src/index");
  const registered = "2026-11-18T18:13:00.000-06:00";

  it("takes effect 31 days after registration", () => {
    expect(effectiveAt(registered)).toBe("2026-12-20T00:13:00.000Z");
  });

  it("places a call before, during or after the waiting period", () => {
    expect(registryState("2026-11-18T23:00:00.000Z", registered)).toBe("before_registration");
    expect(registryState("2026-11-19T00:13:00.000Z", registered)).toBe("waiting_period");
    expect(registryState("2026-12-20T00:12:59.000Z", registered)).toBe("waiting_period");
    expect(registryState("2026-12-20T00:13:00.000Z", registered)).toBe("after_effective");
    expect(registryState(null, registered)).toBe("time_unknown");
    expect(registryState("2026-12-25T00:00:00.000Z", null)).toBe("no_registration");
  });

  it("the earliest registration governs", () => {
    const g = governingRegistration([{ registered_at: "2027-01-01T00:00:00Z" }, { registered_at: registered }]);
    expect(g?.registered_at).toBe(registered);
    expect(governingRegistration([])).toBeNull();
  });
});
