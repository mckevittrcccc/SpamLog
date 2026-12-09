import { Fragment, useMemo, useState } from "react";
import type { Call, Entity } from "@spamlog/api";
import { allCalls, api, downloadFile, type CallFilters } from "../api";
import { ATTRIBUTION, OBSERVATION, PRESERVATION, basis, beforeDnc, bytes, callTime, displayedNumber, outcome, phone, stamp } from "../format";
import { href, useLoad } from "../hooks";
import { Badge, BeforeDnc, ErrorNote, Loading, preservationTone } from "../parts";

export function CallsPage(props: { selected?: string; entities: Map<string, Entity> }) {
  const [filters, setFilters] = useState<CallFilters>({});
  const calls = useLoad(() => allCalls(filters), JSON.stringify(filters));
  const companies = useMemo(
    () => [...props.entities.values()].filter((e) => !e.merged_into_id).sort((a, b) => a.display_name.localeCompare(b.display_name)),
    [props.entities],
  );
  const set = (k: keyof CallFilters, v: string) => setFilters((f) => ({ ...f, [k]: v || undefined }));

  return (
    <div className={`split${props.selected ? " split-open" : ""}`}>
      <section className="list">
        <header className="list-head">
          <h1>Calls</h1>
          <div className="filters">
            <label>
              Attribution
              <select value={filters.attribution ?? ""} onChange={(e) => set("attribution", e.target.value)}>
                <option value="">Any</option>
                {Object.entries(ATTRIBUTION).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>
                ))}
              </select>
            </label>
            <label>
              Company
              <select value={filters.entity_id ?? ""} onChange={(e) => set("entity_id", e.target.value)}>
                <option value="">Any</option>
                {companies.map((e) => (
                  <option key={e.id} value={e.id}>{e.display_name}</option>
                ))}
              </select>
            </label>
            <label>
              Report
              <select value={filters.intake_status ?? ""} onChange={(e) => set("intake_status", e.target.value)}>
                <option value="">Any</option>
                <option value="complete">Finished</option>
                <option value="draft">Draft</option>
              </select>
            </label>
            {calls.data ? <span className="muted count">{calls.data.length} calls</span> : null}
          </div>
        </header>
        {calls.error ? <ErrorNote error={calls.error} /> : null}
        {!calls.data && calls.loading ? <Loading /> : null}
        {calls.data ? <CallTable calls={calls.data} entities={props.entities} selected={props.selected} /> : null}
      </section>
      {props.selected ? <CallDetail key={props.selected} id={props.selected} entities={props.entities} /> : null}
    </div>
  );
}

/** Without a company column (one company's calls), the time is colored by attribution confidence instead. */
export function CallTable(props: { calls: Call[]; entities: Map<string, Entity>; selected?: string; companyColumn?: boolean }) {
  const companyColumn = props.companyColumn ?? true;
  if (props.calls.length === 0) return <p className="muted pad">No calls match. Change a filter, or sync the phone.</p>;
  return (
    <div className="feed">
      <table className="greenbar">
        <thead>
          <tr>
            <th>When</th>
            <th>Number shown</th>
            <th>Duration</th>
            {companyColumn ? <th>Company</th> : null}
            <th>Notes</th>
          </tr>
        </thead>
        <tbody>
          {props.calls.map((c) => (
            <tr
              key={c.id}
              className={c.id === props.selected ? "selected" : undefined}
              onClick={() => (window.location.hash = href({ page: "calls", id: c.id }))}
            >
              <td className="mono nowrap">
                <a
                  href={href({ page: "calls", id: c.id })}
                  className={companyColumn ? undefined : `confidence-${c.attribution.state}`}
                  title={companyColumn ? undefined : ATTRIBUTION[c.attribution.state]}
                >
                  {callTime(c)}
                </a>
                {beforeDnc(c) ? <BeforeDnc /> : null}
                {c.intake_status === "draft" ? <> <Badge>Draft</Badge></> : null}
              </td>
              <td className="mono nowrap">{displayedNumber(c)}</td>
              <td className="mono nowrap">{outcome(c)}</td>
              {companyColumn ? (
                <td className="nowrap">
                  <Company attribution={c.attribution} name={(id) => props.entities.get(id)?.display_name ?? "Unknown"} />
                </td>
              ) : null}
              <td className="notes">{c.notes}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CallDetail(props: { id: string; entities: Map<string, Entity> }) {
  const detail = useLoad(
    () => Promise.all([api.call(props.id), api.observations(props.id), api.assertions(props.id), api.evidence(props.id)]),
    props.id,
  );
  const [history, setHistory] = useState(false);
  const name = (id: string) => props.entities.get(id)?.display_name ?? "Unknown company";

  if (detail.error) return <aside className="detail"><ErrorNote error={detail.error} /></aside>;
  if (!detail.data) return <aside className="detail"><Loading /></aside>;
  const [call, obs, assertions, evidence] = detail.data;
  const observations = history ? obs.items : obs.items.filter((o) => o.active);

  return (
    <aside className="detail">
      <header className="detail-head">
        <h2 className="mono">{callTime(call)}{beforeDnc(call) ? <> <BeforeDnc /></> : null}</h2>
        <a className="close" href={href({ page: "calls" })} aria-label="Close">Close</a>
      </header>
      <p className="company-line">
        <Company attribution={call.attribution} name={name} link />
      </p>

      <dl className="facts">
        <dt>Number shown</dt>
        <dd className="mono">{displayedNumber(call)}</dd>
        {call.numbers.filter((n) => n.role !== "displayed").map((n) => (
          <Fragment key={n.raw_display}>
            <dt>Callback number</dt>
            <dd className="mono">{phone(n)}</dd>
          </Fragment>
        ))}
        <dt>Duration</dt>
        <dd className="mono">{outcome(call)}</dd>
        <dt>Entered</dt>
        <dd className="mono">{stamp(call.recorded_at)}</dd>
        <dt>Revision</dt>
        <dd className="mono">{call.revision}</dd>
      </dl>

      {assertions.items.length > 0 ? (
        <>
          <h3>Company history</h3>
          <table className="plain">
            <thead>
              <tr><th>Entered</th><th>Basis</th><th>Company</th></tr>
            </thead>
            <tbody>
              {assertions.items.map((a) => (
                <tr key={a.id} className={a.active ? undefined : "struck"}>
                  <td className="mono nowrap">{stamp(a.created_at)}</td>
                  <td>{basis(a)}</td>
                  <td>{name(a.object_entity_id)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}

      <div className="row-between">
        <h3>What happened</h3>
        {obs.items.some((o) => !o.active) ? (
          <label className="toggle">
            <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} /> Show replaced
          </label>
        ) : null}
      </div>
      {observations.length === 0 && !call.notes ? <p className="muted">Nothing recorded.</p> : null}
      <ul className="observations">
        {observations.map((o) => (
          <li key={o.id} className={o.active ? undefined : "struck"}>
            <span className="label">{o.is_retraction ? `Withdrawn: ${OBSERVATION[o.kind]}` : OBSERVATION[o.kind]}</span>
            {o.value ? <span>{o.value}</span> : null}
            {o.content ? <span className="muted">{o.content}</span> : null}
          </li>
        ))}
      </ul>
      {call.notes ? <p className="notes-block">{call.notes}</p> : null}

      <h3>Evidence</h3>
      {evidence.items.length === 0 ? <p className="muted">No files.</p> : null}
      <ul className="evidence">
        {evidence.items.map((e) => (
          <li key={e.id}>
            <div className="row-between">
              <span>{e.original_filename ?? "Unnamed file"}</span>
              <Badge tone={preservationTone(e.preservation)}>{PRESERVATION[e.preservation]}</Badge>
            </div>
            <span className="muted">{bytes(e.size_bytes)}, imported {stamp(e.imported_at)}</span>
            <code className="hash">{e.sha256}</code>
            {e.preservation === "preserved_primary" || e.preservation === "backed_up" ? <Download sha256={e.sha256} name={e.original_filename ?? e.sha256} /> : null}
          </li>
        ))}
      </ul>
    </aside>
  );
}

function Download(props: { sha256: string; name: string }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <span>
      <button type="button" className="link" onClick={() => downloadFile(props.sha256, props.name).then(() => setError(null), (e: Error) => setError(e.message))}>
        Download
      </button>
      {error ? <span className="wizard-error"> {error}</span> : null}
    </span>
  );
}

/** Company name(s), colored by how sure the attribution is (hover for the word). */
function Company(props: { attribution: Call["attribution"]; name: (id: string) => string; link?: boolean }) {
  const { state, entity_ids } = props.attribution;
  if (entity_ids.length === 0) return <span className="muted">—</span>;
  return (
    <span className={`confidence-${state}`} title={ATTRIBUTION[state]}>
      {entity_ids.map((id, i) => (
        <span key={id}>
          {i > 0 ? " / " : ""}
          {props.link ? <a href={href({ page: "companies", id })}>{props.name(id)}</a> : props.name(id)}
        </span>
      ))}
    </span>
  );
}
