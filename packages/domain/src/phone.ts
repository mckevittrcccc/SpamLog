import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js";

export type NormalizedNumber =
  | { kind: "number"; e164: string; raw: string; possible: true }
  | { kind: "unparseable"; raw: string };

/**
 * Normalize what the phone displayed. Spoofed and odd numbers are common, so
 * a number only has to be *possible* (right length for its country), not
 * assigned. Anything else keeps its raw text and gets no phone_numbers row.
 */
export function normalizeDisplayedNumber(raw: string, defaultCountry: CountryCode = "US"): NormalizedNumber {
  const trimmed = raw.trim();
  const parsed = parsePhoneNumberFromString(trimmed, defaultCountry);
  if (parsed && parsed.isPossible()) {
    return { kind: "number", e164: parsed.number, raw: trimmed, possible: true };
  }
  return { kind: "unparseable", raw: trimmed };
}
