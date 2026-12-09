import { useState } from "react";
import { api } from "../api";
import { ErrorNote } from "../parts";

const MOCK_CALLS = 50;

/** Synthetic data on the server, for demonstrating the app. */
export function DevSection() {
  const [busy, setBusy] = useState<"add" | "flush" | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const run = async (which: "add" | "flush") => {
    if (which === "flush" && !window.confirm("Delete every mock call and company (including ones from pnpm seed)? Nothing else is touched.")) return;
    setBusy(which);
    setError(null);
    setResult(null);
    try {
      const r = which === "add" ? await api.addMockData(MOCK_CALLS) : await api.flushMockData();
      setResult(`${which === "add" ? "Added" : "Removed"} ${r.calls} calls and ${r.entities} companies.`);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="account-section">
      <h2>Developer</h2>
      <div className="demo-actions">
        <button type="button" className="dev" disabled={busy !== null} onClick={() => run("add")}>
          {busy === "add" ? "Adding…" : "Mock data"}
        </button>
        <button type="button" className="dev" disabled={busy !== null} onClick={() => run("flush")}>
          {busy === "flush" ? "Flushing…" : "Flush mock data"}
        </button>
      </div>
      {result ? <p className="muted">{result}</p> : null}
      {error ? <ErrorNote error={error} /> : null}
    </section>
  );
}
