import { useEffect, useState } from "react";
import type { Pairing } from "@spamlog/api";
import { api } from "../api";
import { ErrorNote } from "../parts";

export function PairPage() {
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    if (!pairing) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pairing]);

  const issue = async () => {
    setError(null);
    try {
      setPairing(await api.pair());
      setNow(Date.now());
    } catch (e) {
      setError(e);
    }
  };

  const left = pairing ? Math.max(0, Math.round((Date.parse(pairing.expires_at) - now) / 1000)) : 0;

  return (
    <section className="account-section">
      <h2>Pair a phone</h2>
      <ol className="steps">
        <li>Get a code.</li>
        <li>On the phone, open Sync, save the address below, and enter the code. The code works once, for ten minutes.</li>
      </ol>
      {pairing && left > 0 ? (
        <div className="code-box">
          <dl className="facts">
            <dt>Address</dt>
            <dd className="mono">
              {pairing.server_urls.length > 0 ? (
                pairing.server_urls.map((u) => <div key={u}>{u}</div>)
              ) : (
                <span className="note-inline">
                  The API is only listening on this computer. Restart it with <code>pnpm dev</code> so the phone can reach it.
                </span>
              )}
            </dd>
            <dt>Code</dt>
            <dd>
              <span className="pair-code mono">{pairing.code}</span>{" "}
              <span className="muted">{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} left</span>
            </dd>
          </dl>
          {pairing.server_urls.length > 1 ? <p className="muted">Use the address on the same network as the phone.</p> : null}
        </div>
      ) : null}
      {pairing && left === 0 ? <p className="note">That code expired.</p> : null}
      <button type="button" onClick={issue}>{pairing ? "Get a new code" : "Get a code"}</button>
      {error ? <ErrorNote error={error} /> : null}
    </section>
  );
}
