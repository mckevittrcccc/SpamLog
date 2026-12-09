import { useMemo, useState } from "react";
import { allEntities, ApiProblem, getToken, setToken, storedToken } from "./api";
import { href, useCallChanges, useLoad, useRoute, type CallChanges } from "./hooks";
import { CallsPage } from "./pages/Calls";
import { CompaniesPage } from "./pages/Companies";
import { DemoPage } from "./pages/Demo";
import { DevSection } from "./pages/Dev";
import { PairPage } from "./pages/Pair";
import { PatternsPage } from "./pages/Patterns";
import { RegistryPage } from "./pages/Registry";
import { ErrorNote, Loading } from "./parts";

const docsUrl = `${window.location.protocol}//${window.location.hostname}:3000/docs`;

export function App() {
  const [token, setTokenState] = useState(getToken());
  if (!token) return <SignIn onToken={(t) => (setToken(t), setTokenState(t))} />;
  return <Shell onSignOut={() => (setToken(null), setTokenState(null))} />;
}

function SignIn(props: { onToken: (t: string) => void; message?: string }) {
  const [value, setValue] = useState("");
  return (
    <main className="signin">
      <h1>SpamLog</h1>
      {props.message ? <p className="note note-bad">{props.message}</p> : null}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value.trim()) props.onToken(value.trim());
        }}
      >
        <label>
          Token
          <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="slt_…" autoFocus spellCheck={false} />
        </label>
        <button type="submit">Sign in</button>
      </form>
      <p className="muted">
        <code>pnpm dev</code> keeps one in <code>.env</code> as <code>SPAMLOG_TOKEN</code>. With the server stopped, <code>pnpm run token create web</code> makes another.
      </p>
    </main>
  );
}

function Shell(props: { onSignOut: () => void }) {
  const route = useRoute();
  const [epoch, setEpoch] = useState(0);
  const changes = useCallChanges(epoch);
  const entities = useLoad(allEntities, `entities:${route.page}:${epoch}`);
  const byId = useMemo(() => new Map((entities.data ?? []).map((e) => [e.id, e])), [entities.data]);

  if (entities.error instanceof ApiProblem && entities.error.status === 401) {
    // A saved token the server no longer knows (e.g. after a reset): drop it and use the one from .env.
    if (storedToken()) {
      setToken(null);
      window.location.reload();
      return null;
    }
    return <SignIn message="The server doesn’t accept that token." onToken={(t) => (setToken(t), window.location.reload())} />;
  }

  const tabs = [
    { page: "calls", label: "Calls" },
    { page: "companies", label: "Companies" },
    { page: "patterns", label: "Patterns" },
  ] as const;

  return (
    <div className="shell">
      <nav className="top" aria-label="Main">
        <span className="brand">SpamLog</span>
        {tabs.map((n) => (
          <a key={n.page} className="tab" draggable={false} href={href({ page: n.page })} aria-current={route.page === n.page ? "page" : undefined}>
            {n.label}
          </a>
        ))}
        <span className="top-gap" />
        <a className="tab" draggable={false} href={href({ page: "curl" })} aria-current={route.page === "curl" ? "page" : undefined}>Curl Wizard</a>
        <a className="tab" draggable={false} href={href({ page: "account" })} aria-current={route.page === "account" ? "page" : undefined}>Account</a>
        <a className="tab" draggable={false} href={docsUrl} target="_blank" rel="noreferrer">API docs</a>
      </nav>
      {changes ? <ChangesBanner changes={changes} onRefresh={() => setEpoch((n) => n + 1)} /> : null}
      <main className="main" key={epoch}>
        {entities.error ? <ErrorNote error={entities.error} /> : null}
        {!entities.data && !entities.error ? <Loading /> : null}
        {entities.data ? (
          <>
            {route.page === "calls" ? <CallsPage selected={route.id} entities={byId} /> : null}
            {route.page === "companies" ? <CompaniesPage selected={route.id} entities={byId} /> : null}
            {route.page === "patterns" ? <PatternsPage entities={byId} /> : null}
            {route.page === "curl" ? <DemoPage entities={byId} /> : null}
            {route.page === "account" ? (
              <section className="page">
                <h1>Account</h1>
                <RegistryPage />
                <PairPage />
                <DevSection />
                {storedToken() ? (
                  <section className="account-section">
                    <button type="button" className="secondary" onClick={props.onSignOut}>Sign out</button>
                  </section>
                ) : null}
              </section>
            ) : null}
          </>
        ) : null}
      </main>
    </div>
  );
}

function ChangesBanner(props: { changes: CallChanges; onRefresh: () => void }) {
  const { added, deleted, changed } = props.changes;
  const parts = ([["added", added], ["deleted", deleted], ["changed", changed]] as const)
    .filter(([, n]) => n > 0)
    .map(([word, n], i) => (i === 0 ? `${n} ${n === 1 ? "call" : "calls"} ${word}` : `${n} ${word}`));
  return (
    <div className="changes-banner" role="status">
      <span>{parts.join(", ")} since this page loaded.</span>
      <button type="button" onClick={props.onRefresh}>Refresh</button>
    </div>
  );
}
