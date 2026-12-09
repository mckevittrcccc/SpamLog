import { useCallback, useEffect, useState } from "react";
import type { Call } from "@spamlog/api";
import { allCalls } from "./api";

export type Route =
  | { page: "calls"; id?: string }
  | { page: "companies"; id?: string }
  | { page: "patterns" }
  | { page: "curl" }
  | { page: "account" };

function parse(hash: string): Route {
  const [, page, id] = hash.replace(/^#/, "").split("/");
  if (page === "companies") return { page, id };
  if (page === "patterns" || page === "account" || page === "curl") return { page };
  if (page === "demo") return { page: "curl" };
  if (page === "registry" || page === "pair") return { page: "account" };
  return { page: "calls", id };
}

export const href = (r: Route) => `#/${r.page}${"id" in r && r.id ? `/${r.id}` : ""}`;

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(window.location.hash));
  useEffect(() => {
    const on = () => setRoute(parse(window.location.hash));
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

export type Loadable<T> = { data: T | null; error: unknown; loading: boolean; reload: () => void };

/** Runs `load` whenever `key` changes; keeps the previous data while reloading. */
export function useLoad<T>(load: () => Promise<T>, key: string): Loadable<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);
  const run = useCallback(load, [key, nonce]);
  useEffect(() => {
    let live = true;
    setLoading(true);
    run().then(
      (d) => live && (setData(d), setError(null), setLoading(false)),
      (e) => live && (setError(e), setLoading(false)),
    );
    return () => {
      live = false;
    };
  }, [run]);
  return { data, error, loading, reload: () => setNonce((n) => n + 1) };
}

export type CallChanges = { added: number; deleted: number; changed: number };

const POLL_MS = 10_000;

/** What a call looks like to the list: anything here changing counts as a change. */
const signature = (c: Call) => `${c.revision}|${c.attribution.state}|${c.attribution.entity_ids.join(",")}|${c.registry_state}`;

/**
 * Polls the server's calls while the tab is visible and counts what differs from
 * the snapshot taken when `epoch` last changed. Null until something differs.
 */
export function useCallChanges(epoch: number): CallChanges | null {
  const [changes, setChanges] = useState<CallChanges | null>(null);
  useEffect(() => {
    let live = true;
    let baseline: Map<string, string> | null = null;
    setChanges(null);
    const snapshot = async () => new Map((await allCalls({})).map((c) => [c.id, signature(c)]));
    const check = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const now = await snapshot();
        if (!live) return;
        if (!baseline) {
          baseline = now;
          return;
        }
        let added = 0;
        let changed = 0;
        for (const [id, sig] of now) {
          const before = baseline.get(id);
          if (before === undefined) added++;
          else if (before !== sig) changed++;
        }
        let deleted = 0;
        for (const id of baseline.keys()) if (!now.has(id)) deleted++;
        setChanges(added || deleted || changed ? { added, deleted, changed } : null);
      } catch {
        // Offline or server restarting: try again on the next tick.
      }
    };
    void check();
    const timer = setInterval(check, POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [epoch]);
  return changes;
}
