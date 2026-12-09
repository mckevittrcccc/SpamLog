import type { ReactNode } from "react";
import { ApiProblem } from "./api";

export type Tone = "neutral" | "good" | "warn" | "bad" | "info";

export function Badge(props: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge badge-${props.tone ?? "neutral"}`}>{props.children}</span>;
}

export const preservationTone = (state: string): Tone =>
  state === "backed_up" || state === "preserved_primary" ? "good" : state === "failed" ? "bad" : "warn";

export function BeforeDnc() {
  return <span className="before-dnc">⚠ Before DNC</span>;
}

export function ErrorNote(props: { error: unknown }) {
  const e = props.error;
  if (e instanceof ApiProblem && e.status === 0) {
    return <p className="note note-bad">Can’t reach the API. Start it with <code>pnpm dev</code> in the repo.</p>;
  }
  return <p className="note note-bad">{e instanceof Error ? e.message : String(e)}</p>;
}

export function Loading() {
  return <p className="muted">Loading…</p>;
}
