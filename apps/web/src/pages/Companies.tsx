import { useMemo, useState } from "react";
import type { Entity } from "@spamlog/api";
import { allCalls } from "../api";
import { ENTITY_KIND } from "../format";
import { href, useLoad } from "../hooks";
import { ErrorNote, Loading } from "../parts";
import { CallTable } from "./Calls";

export function CompaniesPage(props: { selected?: string; entities: Map<string, Entity> }) {
  const [q, setQ] = useState("");
  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return [...props.entities.values()]
      .filter((e) => !e.merged_into_id)
      .filter((e) => !needle || e.display_name.toLowerCase().includes(needle) || e.aliases.some((a) => a.toLowerCase().includes(needle)))
      .sort((a, b) => b.counts.calls - a.counts.calls || a.display_name.localeCompare(b.display_name));
  }, [props.entities, q]);

  return (
    <div className={`split${props.selected ? " split-open" : ""}`}>
      <section className="list">
        <header className="list-head">
          <h1>Companies</h1>
          <div className="filters">
            <label>
              Search
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name or alias" />
            </label>
            <span className="muted count">{list.length} companies</span>
          </div>
        </header>
        {list.length === 0 ? <p className="muted pad">No companies match.</p> : null}
        <div className="feed">
          <table className="greenbar">
            <thead>
              <tr>
                <th>Name</th>
                <th>Kind</th>
                <th className="num">Calls</th>
                <th>Also called</th>
              </tr>
            </thead>
            <tbody>
              {list.map((e) => (
                <tr
                  key={e.id}
                  className={e.id === props.selected ? "selected" : undefined}
                  onClick={() => (window.location.hash = href({ page: "companies", id: e.id }))}
                >
                  <td className="nowrap">
                    <Name entity={e} />
                  </td>
                  <td className="nowrap">{ENTITY_KIND[e.kind]}</td>
                  <td className="num mono nowrap"><CallCounts entity={e} /></td>
                  <td className="muted nowrap">{e.aliases.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {props.selected ? <CompanyDetail key={props.selected} id={props.selected} entities={props.entities} /> : null}
    </div>
  );
}

function CompanyDetail(props: { id: string; entities: Map<string, Entity> }) {
  const e = props.entities.get(props.id);
  const calls = useLoad(() => allCalls({ entity_id: props.id }), props.id);
  if (!e) return <aside className="detail"><p className="muted">This company no longer exists.</p></aside>;
  const merged = e.merged_into_id ? props.entities.get(e.merged_into_id) : undefined;

  return (
    <aside className="detail detail-wide">
      <header className="detail-head">
        <h2><Name entity={e} link={false} /></h2>
        <a className="close" href={href({ page: "companies" })} aria-label="Close">Close</a>
      </header>
      {merged ? (
        <p className="note">Merged into <a href={href({ page: "companies", id: merged.id })}>{merged.display_name}</a>.</p>
      ) : null}
      <dl className="facts">
        <dt>Kind</dt>
        <dd>{ENTITY_KIND[e.kind]}</dd>
        <dt>Also called</dt>
        <dd>{e.aliases.length ? e.aliases.join(", ") : <span className="muted">—</span>}</dd>
        <dt>Calls</dt>
        <dd className="mono"><CallCounts entity={e} /></dd>
      </dl>
      {e.notes ? <p className="notes-block">{e.notes}</p> : null}
      <h3>Calls attributed to it</h3>
      {calls.error ? <ErrorNote error={calls.error} /> : null}
      {calls.data ? <CallTable calls={calls.data} entities={props.entities} companyColumn={false} /> : <Loading />}
    </aside>
  );
}

/** Provisional companies (identity not yet confirmed) are greyed; hover for the word. */
function Name(props: { entity: Entity; link?: boolean }) {
  const e = props.entity;
  const text = props.link === false ? e.display_name : <a href={href({ page: "companies", id: e.id })}>{e.display_name}</a>;
  return e.provisional ? <span className="provisional" title="Provisional">{text}</span> : text;
}

/** Total calls, then how many are verified (green) and tentative (amber). */
function CallCounts(props: { entity: Entity }) {
  const { calls, verified, tentative } = props.entity.counts;
  return (
    <>
      {calls}
      {verified > 0 ? <span className="confidence-verified count-part" title="Verified">{verified}</span> : null}
      {tentative > 0 ? <span className="confidence-tentative count-part" title="Tentative">{tentative}</span> : null}
    </>
  );
}
