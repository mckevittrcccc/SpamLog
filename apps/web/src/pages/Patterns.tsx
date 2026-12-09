import type { Entity } from "@spamlog/api";
import { allCalls, api } from "../api";
import { href, useLoad } from "../hooks";
import { ErrorNote, Loading } from "../parts";
import { CallTable } from "./Calls";

export function PatternsPage(props: { entities: Map<string, Entity> }) {
  const data = useLoad(() => Promise.all([api.findings(), allCalls({})]), "patterns");
  if (data.error) return <section className="page"><ErrorNote error={data.error} /></section>;
  if (!data.data) return <section className="page"><Loading /></section>;
  const [findings, calls] = data.data;
  const byId = new Map(calls.map((c) => [c.id, c]));

  return (
    <section className="page page-wide">
      <h1>Patterns</h1>
      <p className="muted lede">Companies with three or more calls linked to them.</p>
      {findings.items.length === 0 ? <p className="muted">None yet.</p> : null}
      {findings.items.map((f) => {
        const { counts } = f;
        const supporting = f.support.flatMap((s) => (s.type === "call" && byId.has(s.id) ? [byId.get(s.id)!] : []));
        const tone = counts.tentative > 0 ? "tentative" : "verified";
        return (
          <article key={f.subject_key} className="finding">
            <header className="finding-head">
              <h2>
                <a className={`confidence-${tone}`} href={href({ page: "companies", id: f.entity_id })}>
                  {props.entities.get(f.entity_id)?.display_name ?? "Unknown company"}
                </a>
              </h2>
              <span className="stat"><b>{counts.calls}</b> calls</span>
              {counts.after_stop_request ? (
                <span className="stat stat-bad"><b>{counts.after_stop_request}</b> after you asked them to stop</span>
              ) : null}
              {counts.after_dnc ? <span className="stat stat-bad"><b>{counts.after_dnc}</b> after DNC took effect</span> : null}
            </header>
            <CallTable calls={supporting} entities={props.entities} companyColumn={false} />
          </article>
        );
      })}
    </section>
  );
}
