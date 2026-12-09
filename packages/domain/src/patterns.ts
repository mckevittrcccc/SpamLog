import type { Urgency } from "./enums";
import type { CallAttribution } from "./attribution";

/**
 * Deterministic pattern rules. Each rule is a pure function from records to
 * findings that name their supporting records. Findings state counts (facts)
 * and hedged possibilities (inferences); they never make legal judgments.
 */

export type RecordRef = { type: "call" | "observation" | "entity" | "evidence"; id: string };

export type Finding = {
  rule_id: "repeat_contact";
  /** Stable key identifying the finding across evaluations. */
  subject_key: string;
  entity_id: string;
  facts: string[];
  inferences: string[];
  support: RecordRef[];
  uncertainty: { verified: number; tentative: number };
  /** The facts as numbers. `null` when there is no stop request (or no registration) to count after. */
  counts: { calls: number; verified: number; tentative: number; after_stop_request: number | null; after_dnc: number | null };
  suggested_action: string;
  urgency: Urgency;
};

type CallLite = { id: string; occurred_at: string | null };
type ObservationLite = { id: string; kind: string; call_id: string | null; supersedes_id: string | null; is_retraction: boolean };

/** Observations not replaced by a later correction and not retractions. */
export function activeObservations<T extends ObservationLite>(observations: readonly T[]): T[] {
  const replaced = new Set(observations.map((o) => o.supersedes_id).filter((x): x is string => x !== null));
  return observations.filter((o) => !replaced.has(o.id) && !o.is_retraction);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Repeated contact: an entity with at least `threshold` currently attributed
 * calls. The threshold is a personal review preference, not a legal standard.
 * Calls dated after a documented do-not-call request on any of the entity's
 * calls are counted separately; undated calls are never counted as "after".
 */
export function findRepeatContact(input: {
  calls: readonly CallLite[];
  attributions: ReadonlyMap<string, CallAttribution>;
  observations: readonly ObservationLite[];
  threshold: number;
  /** When the Do Not Call registration took effect, if one is recorded. */
  registryEffectiveAt?: string | null;
}): Finding[] {
  const callsById = new Map(input.calls.map((c) => [c.id, c]));
  const active = activeObservations(input.observations);
  const dncByCall = new Map<string, ObservationLite[]>();
  for (const o of active) {
    if (o.kind !== "requested_no_further_calls" || !o.call_id) continue;
    dncByCall.set(o.call_id, [...(dncByCall.get(o.call_id) ?? []), o]);
  }

  const byEntity = new Map<string, CallAttribution[]>();
  for (const a of input.attributions.values()) {
    if (a.state !== "verified" && a.state !== "tentative") continue;
    const id = a.entity_ids[0]!;
    byEntity.set(id, [...(byEntity.get(id) ?? []), a]);
  }

  const findings: Finding[] = [];
  for (const [entityId, attrs] of byEntity) {
    if (attrs.length < input.threshold) continue;
    const verified = attrs.filter((a) => a.state === "verified").length;
    const tentative = attrs.length - verified;
    const callIds = attrs.map((a) => a.call_id);

    // Earliest dated do-not-call request among this entity's calls.
    let firstDnc: { at: string; obs: ObservationLite[] } | null = null;
    for (const id of callIds) {
      const at = callsById.get(id)?.occurred_at;
      const obs = dncByCall.get(id);
      if (!at || !obs) continue;
      if (!firstDnc || at < firstDnc.at) firstDnc = { at, obs };
    }
    const after = firstDnc
      ? callIds.filter((id) => {
          const at = callsById.get(id)?.occurred_at;
          return at !== null && at !== undefined && at > firstDnc!.at;
        })
      : [];

    const facts = [
      `${plural(attrs.length, "call")} currently associated with this entity.`,
      `${verified} verified by you, ${tentative} tentative.`,
    ];
    if (firstDnc) facts.push(`${plural(after.length, "call")} dated after a documented request not to call again.`);
    const effective = input.registryEffectiveAt;
    let afterDnc: number | null = null;
    if (effective) {
      const afterRegistry = callIds.filter((id) => {
        const at = callsById.get(id)?.occurred_at;
        return at !== null && at !== undefined && Date.parse(at) >= Date.parse(effective);
      });
      afterDnc = afterRegistry.length;
      facts.push(
        `${plural(afterRegistry.length, "call")} dated after the Do Not Call registration took effect.`,
      );
    }
    const inferences =
      tentative > 0 ? [`The ${plural(tentative, "tentative association")} may not involve this entity.`] : [];

    findings.push({
      rule_id: "repeat_contact",
      subject_key: `entity:${entityId}`,
      entity_id: entityId,
      facts,
      inferences,
      support: [
        { type: "entity", id: entityId },
        ...callIds.map((id) => ({ type: "call" as const, id })),
        ...(firstDnc?.obs.map((o) => ({ type: "observation" as const, id: o.id })) ?? []),
      ],
      uncertainty: { verified, tentative },
      counts: {
        calls: attrs.length,
        verified,
        tentative,
        after_stop_request: firstDnc ? after.length : null,
        after_dnc: afterDnc,
      },
      suggested_action:
        tentative > 0
          ? "Review the tentative associations, then consider whether to start an investigation."
          : "Consider whether to start an investigation for this entity.",
      urgency: "review",
    });
  }
  return findings.sort((a, b) => b.support.length - a.support.length || a.subject_key.localeCompare(b.subject_key));
}
