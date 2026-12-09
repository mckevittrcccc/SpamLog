import type { AssertionBasis, AssertionRelation, AssertionStatus, InvolvedRole } from "./enums";

export type SubjectKind = "call" | "phone_number" | "entity";

/**
 * The only allowed assertion shapes. Every object is an entity; the relation
 * fixes the subject kind. Adding a relation means adding a row here — there is
 * no free-form ontology.
 */
export const ASSERTION_SHAPES: Readonly<Record<AssertionRelation, { subject: SubjectKind; needsRole: boolean }>> = {
  caller_claimed_to_represent: { subject: "call", needsRole: false },
  involved: { subject: "call", needsRole: true },
  used_by: { subject: "phone_number", needsRole: false },
  acts_for: { subject: "entity", needsRole: false },
  same_as: { subject: "entity", needsRole: false },
};

/**
 * Status follows from basis. A caller's claim or a hunch is never more than
 * unverified; only independent evidence is "supported"; only the user's own
 * explicit verification can verify or reject.
 */
export const ALLOWED_STATUS_BY_BASIS: Readonly<Record<AssertionBasis, readonly AssertionStatus[]>> = {
  caller_statement: ["unverified"],
  user_suspicion: ["unverified"],
  independent_evidence: ["supported"],
  user_verification: ["verified", "rejected"],
};

export function defaultStatusForBasis(basis: AssertionBasis): AssertionStatus {
  // Safe: every basis lists at least one status.
  return ALLOWED_STATUS_BY_BASIS[basis][0]!;
}

export type AssertionShapeInput = {
  relation: AssertionRelation;
  subjectKind: SubjectKind;
  subjectId: string;
  objectEntityId: string;
  involvedRole: InvolvedRole | null;
  basis: AssertionBasis;
  status: AssertionStatus;
};

/** Returns a list of human-readable problems; empty means valid. */
export function assertionProblems(a: AssertionShapeInput): string[] {
  const problems: string[] = [];
  const shape = ASSERTION_SHAPES[a.relation];
  if (shape.subject !== a.subjectKind) {
    problems.push(`${a.relation} requires a ${shape.subject} subject, got ${a.subjectKind}`);
  }
  if (shape.needsRole && a.involvedRole === null) problems.push(`${a.relation} requires an involved role`);
  if (!shape.needsRole && a.involvedRole !== null) problems.push(`${a.relation} does not take an involved role`);
  if (a.subjectKind === "entity" && a.subjectId === a.objectEntityId) {
    problems.push("an entity cannot be related to itself");
  }
  if (!ALLOWED_STATUS_BY_BASIS[a.basis].includes(a.status)) {
    problems.push(`basis ${a.basis} cannot carry status ${a.status}`);
  }
  return problems;
}
