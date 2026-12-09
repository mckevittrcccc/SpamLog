// Do Not Call registration: telemarketers get a waiting period to update their
// lists after a number is registered. Each call is placed relative to the
// earliest registration on record. This is a date comparison only; whether a
// particular call was allowed depends on facts the app does not judge.

export const DNC_WAITING_DAYS = 31;

export const RegistryState = [
  "no_registration",
  "time_unknown",
  "before_registration",
  "waiting_period",
  "after_effective",
] as const;
export type RegistryState = (typeof RegistryState)[number];

export const REGISTRY_LABEL: Record<RegistryState, string> = {
  no_registration: "No registration on record",
  time_unknown: "Time unknown",
  before_registration: "Before registration",
  waiting_period: "Within the 31-day waiting period",
  after_effective: "After registration took effect",
};

export function effectiveAt(registeredAt: string): string {
  return new Date(Date.parse(registeredAt) + DNC_WAITING_DAYS * 86_400_000).toISOString();
}

/** The registration that counts: the earliest one recorded. */
export function governingRegistration<T extends { registered_at: string }>(registrations: readonly T[]): T | null {
  return [...registrations].sort((a, b) => Date.parse(a.registered_at) - Date.parse(b.registered_at))[0] ?? null;
}

export function registryState(occurredAt: string | null, registeredAt: string | null): RegistryState {
  if (registeredAt === null) return "no_registration";
  if (occurredAt === null) return "time_unknown";
  const t = Date.parse(occurredAt);
  if (t < Date.parse(registeredAt)) return "before_registration";
  if (t < Date.parse(effectiveAt(registeredAt))) return "waiting_period";
  return "after_effective";
}
