import { useEffect, useMemo, useRef, useState } from "react";
import type { Call, Entity } from "@spamlog/api";
import { allCalls, getToken } from "../api";
import { callTime, displayedNumber, stamp } from "../format";
import { useLoad } from "../hooks";

// Builds curl commands for the API, one question at a time. Nothing here
// calls the API itself: the output is text to paste into a terminal.

const API = `${window.location.protocol}//${window.location.hostname}:3000`;

// ---------------------------------------------------------------------------
// Generated placeholder values

const WORDS = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua enim ad minim veniam quis nostrud exercitation ullamco laboris nisi aliquip ex ea commodo consequat".split(" ");
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(Math.random() * xs.length)]!;
const cap = (w: string) => w[0]!.toUpperCase() + w.slice(1);
const words = (n: number) => Array.from({ length: n }, () => pick(WORDS));
const sentence = () => `${cap(words(6 + Math.floor(Math.random() * 8)).join(" "))}.`;
const companyName = () => `${cap(pick(WORDS))} ${cap(pick(WORDS))} ${pick(["LLC", "Inc", "Group", "Services"])}`;
const phoneNumber = () => `${pick(["214", "469", "972", "817"])}.555.01${String(Math.floor(Math.random() * 100)).padStart(2, "0")}`;
const duration = () => {
  const s = 15 + Math.floor(Math.random() * 400);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const recentStamp = () => {
  const d = new Date(Date.now() - Math.floor(Math.random() * 7 * 86_400_000));
  return stamp(d.toISOString());
};

// ---------------------------------------------------------------------------
// Parsing what was typed

/** yymmddhhmm, with any separators between the date, hours and minutes. 24-hour. */
function parseWhen(text: string): Date | null {
  const m = /^(\d{2})(\d{2})(\d{2})\D*(\d{1,2})\D*(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const [yy, mo, dd, hh, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (hh > 23 || mi > 59) return null;
  const d = new Date(2000 + yy, mo - 1, dd, hh, mi);
  return d.getMonth() === mo - 1 && d.getDate() === dd ? d : null;
}

/** Local time as ISO 8601 with the offset, e.g. 2026-11-24T16:30:00-06:00. */
function isoLocal(d: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:00${sign}${two(Math.floor(Math.abs(off) / 60))}:${two(Math.abs(off) % 60)}`;
}

function parseDuration(text: string): number | null {
  const m = /^(\d+):([0-5]\d)$/.exec(text.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// ---------------------------------------------------------------------------
// Commands

type Ctx = { auth: string; jq: boolean; calls: Call[]; entities: Entity[] };
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const uuid = () => crypto.randomUUID();

function curl(ctx: Ctx, method: string, path: string, opts: { body?: unknown; ifMatch?: number } = {}): string {
  // Double quotes so $SPAMLOG_TOKEN expands; tokens are URL-safe characters only.
  const lines = [`curl -sS -X ${method} ${sq(API + path)}`, `  -H "Authorization: Bearer ${ctx.auth}"`];
  if (opts.ifMatch !== undefined) lines.push(`  -H ${sq(`If-Match: "${opts.ifMatch}"`)}`);
  if (opts.body !== undefined) lines.push(`  -H 'content-type: application/json'`, `  -d ${sq(JSON.stringify(opts.body))}`);
  return lines.join(" \\\n") + (ctx.jq ? " | jq" : "");
}

const SURENESS = {
  said: { relation: "caller_claimed_to_represent", basis: "caller_statement" },
  suspect: { relation: "involved", basis: "user_suspicion" },
  verified: { relation: "involved", basis: "user_verification" },
} as const;

/** Reuses a company with the same name, or creates one. */
function companyRef(ctx: Ctx, name: string): { id: string; create: string | null } {
  const existing = ctx.entities.find((e) => !e.merged_into_id && e.display_name.toLowerCase() === name.toLowerCase());
  if (existing) return { id: existing.id, create: null };
  const id = uuid();
  return { id, create: curl(ctx, "POST", "/entities", { body: { id, kind: "business", display_name: name } }) };
}

// ---------------------------------------------------------------------------
// Wizards

type Values = Record<string, string>;
type Field = {
  key: string;
  title: string;
  help?: string;
  kind: "text" | "choice" | "call" | "company" | "file";
  choices?: readonly (readonly [string, string])[];
  fill?: { label: string; make: () => string };
  initial?: string;
  optional?: boolean;
  check?: (v: string) => string | null;
  preview?: (v: string) => string | null;
  when?: (values: Values) => boolean;
};
type Wizard = { id: string; label: string; fields: Field[]; build: (v: Values, ctx: Ctx) => string };

const callField: Field = { key: "call", title: "Which call?", kind: "call" };

/** What the file input keeps: the file's name, size, type and hash. */
type PickedFile = { name: string; size: number; type: string; sha256: string };
const picked = (v: string) => JSON.parse(v) as PickedFile;
const sureField = (when?: Field["when"]): Field => ({
  key: "sure",
  title: "How sure are you that it's them?",
  kind: "choice",
  choices: [
    ["said", "They said so"],
    ["suspect", "I suspect it"],
    ["verified", "I verified it"],
  ],
  initial: "said",
  when,
});

const WIZARDS: Wizard[] = [
  {
    id: "add-call",
    label: "Add a call",
    fields: [
      {
        key: "when",
        title: "When did they call?",
        help: "yymmddhhmm in 24-hour time. Separators are fine: 261124 1630, 261124-16:30.",
        kind: "text",
        fill: { label: "Random", make: recentStamp },
        check: (v) => (parseWhen(v) ? null : "Use yymmddhhmm, e.g. 2611241630."),
        preview: (v) => {
          const d = parseWhen(v);
          return d ? d.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" }) : null;
        },
      },
      {
        key: "number",
        title: "What number did it show?",
        help: "Leave empty for no caller ID.",
        kind: "text",
        optional: true,
        fill: { label: "Random", make: phoneNumber },
      },
      {
        key: "answered",
        title: "Did you answer?",
        kind: "choice",
        choices: [
          ["answered", "Answered"],
          ["missed", "Unanswered"],
          ["voicemail", "Went to voicemail"],
        ],
        initial: "answered",
      },
      {
        key: "duration",
        title: "How long was it?",
        help: "m:ss. Leave empty if you don't know.",
        kind: "text",
        optional: true,
        fill: { label: "Random", make: duration },
        check: (v) => (v.trim() === "" || parseDuration(v) !== null ? null : "Use m:ss, e.g. 2:05."),
        when: (v) => v.answered !== "missed",
      },
      {
        key: "company",
        title: "Who was it?",
        help: "A company name. An existing company with the same name is reused. Leave empty if you don't know.",
        kind: "text",
        optional: true,
        fill: { label: "Lorem", make: companyName },
      },
      sureField((v) => (v.company ?? "").trim() !== ""),
      {
        key: "notes",
        title: "What was it about?",
        kind: "text",
        optional: true,
        fill: { label: "Lorem", make: sentence },
      },
    ],
    build: (v, ctx) => {
      const id = uuid();
      const number = (v.number ?? "").trim();
      const secs = parseDuration(v.duration ?? "");
      const cmds: string[] = [];
      const name = (v.company ?? "").trim();
      const company = name ? companyRef(ctx, name) : null;
      if (company?.create) cmds.push(company.create);
      cmds.push(
        curl(ctx, "POST", "/calls", {
          body: {
            id,
            occurred_at: isoLocal(parseWhen(v.when!)!),
            occurred_precision: "exact",
            occurred_tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
            direction: "incoming",
            answered: v.answered,
            duration_seconds: v.answered === "missed" ? null : secs,
            caller_id_presented: number ? "yes" : "no",
            numbers: number ? [{ role: "displayed", raw_display: number }] : [],
            notes: (v.notes ?? "").trim(),
          },
        }),
      );
      if (company) {
        const s = SURENESS[v.sure as keyof typeof SURENESS];
        if (v.sure === "said") {
          cmds.push(curl(ctx, "POST", `/calls/${id}/observations`, { body: { id: uuid(), kind: "claimed_company_name", value: name } }));
        }
        cmds.push(curl(ctx, "POST", `/calls/${id}/assertions`, { body: { id: uuid(), object_entity_id: company.id, ...s } }));
      }
      return cmds.join(" &&\n");
    },
  },
  {
    id: "list-calls",
    label: "List calls",
    fields: [
      {
        key: "limit",
        title: "How many, newest first?",
        kind: "text",
        initial: "5",
        check: (v) => (/^\d+$/.test(v.trim()) && Number(v) >= 1 && Number(v) <= 200 ? null : "A number from 1 to 200."),
      },
    ],
    build: (v, ctx) => curl(ctx, "GET", `/calls?limit=${Number(v.limit)}`),
  },
  {
    id: "change-call",
    label: "Change a call's notes",
    fields: [callField, { key: "notes", title: "New notes", kind: "text", fill: { label: "Lorem", make: sentence } }],
    build: (v, ctx) => {
      const call = ctx.calls.find((c) => c.id === v.call)!;
      return curl(ctx, "PATCH", `/calls/${call.id}`, { ifMatch: call.revision, body: { notes: v.notes!.trim() } });
    },
  },
  {
    id: "note",
    label: "Add a note to a call",
    fields: [
      callField,
      {
        key: "kind",
        title: "What kind of note?",
        kind: "choice",
        choices: [
          ["claimed_company_name", "Who the caller said they were"],
          ["requested_no_further_calls", "I asked them to stop calling"],
          ["statement", "Something they said"],
        ],
        initial: "statement",
      },
      { key: "value", title: "The note", kind: "text", fill: { label: "Lorem", make: sentence } },
    ],
    build: (v, ctx) => curl(ctx, "POST", `/calls/${v.call}/observations`, { body: { id: uuid(), kind: v.kind, value: v.value!.trim() } }),
  },
  {
    id: "link",
    label: "Link a call to a company",
    fields: [callField, { key: "company", title: "Which company?", kind: "company" }, sureField()],
    build: (v, ctx) => {
      const s = SURENESS[v.sure as keyof typeof SURENESS];
      return curl(ctx, "POST", `/calls/${v.call}/assertions`, { body: { id: uuid(), object_entity_id: v.company, ...s } });
    },
  },
  {
    id: "delete-call",
    label: "Delete a call",
    fields: [callField],
    build: (v, ctx) => {
      const call = ctx.calls.find((c) => c.id === v.call)!;
      return curl(ctx, "DELETE", `/calls/${call.id}`, { ifMatch: call.revision });
    },
  },
  {
    id: "upload",
    label: "Upload a recording",
    fields: [
      callField,
      {
        key: "file",
        title: "Which file?",
        help: "Its hash is worked out in this page; the file isn't sent anywhere. Run the commands from the folder the file is in.",
        kind: "file",
        preview: (v) => {
          const f = picked(v);
          return `${f.size} bytes · SHA-256 ${f.sha256}`;
        },
      },
    ],
    build: (v, ctx) => {
      const f = picked(v.file!);
      const type = f.type || "application/octet-stream";
      const record = curl(ctx, "POST", `/calls/${v.call}/evidence`, {
        body: { id: uuid(), sha256: f.sha256, size_bytes: f.size, original_filename: f.name, mime_type: f.type || null },
      });
      // -i shows the 202 and its Location header.
      const upload = [
        `curl -sS -i -X PUT ${sq(`${API}/blobs/${f.sha256}`)}`,
        `  -H "Authorization: Bearer ${ctx.auth}"`,
        `  -H ${sq(`content-type: ${type}`)}`,
        `  --data-binary @${sq(f.name)}`,
      ].join(" \\\n");
      return [record, upload, curl(ctx, "GET", `/blobs/${f.sha256}`)].join("\n\n");
    },
  },
  {
    id: "add-company",
    label: "Add a company",
    fields: [
      { key: "name", title: "Company name", kind: "text", fill: { label: "Lorem", make: companyName } },
      {
        key: "kind",
        title: "What kind?",
        kind: "choice",
        choices: [
          ["business", "Business"],
          ["call_center", "Call center"],
          ["lead_generator", "Lead generator"],
          ["other", "Other"],
        ],
        initial: "business",
      },
    ],
    build: (v, ctx) => curl(ctx, "POST", "/entities", { body: { id: uuid(), kind: v.kind, display_name: v.name!.trim() } }),
  },
  {
    id: "delete-company",
    label: "Delete a company",
    fields: [{ key: "company", title: "Which company?", kind: "company" }],
    build: (v, ctx) => {
      const e = ctx.entities.find((x) => x.id === v.company)!;
      return curl(ctx, "DELETE", `/entities/${e.id}`, { ifMatch: e.revision });
    },
  },
];

// ---------------------------------------------------------------------------
// Page

export function DemoPage(props: { entities: Map<string, Entity> }) {
  const calls = useLoad(() => allCalls({}), "demo-calls");
  const [wizard, setWizard] = useState<Wizard | null>(null);
  const [step, setStep] = useState(0);
  const [values, setValues] = useState<Values>({});
  const [error, setError] = useState<string | null>(null);
  const [command, setCommand] = useState<string | null>(null);
  const [inlineToken, setInlineToken] = useState(true);
  const [jq, setJq] = useState(true);
  const entities = useMemo(() => [...props.entities.values()].filter((e) => !e.merged_into_id), [props.entities]);

  const steps = wizard ? wizard.fields.filter((f) => !f.when || f.when(values)) : [];
  const field = steps[step];
  const ctx: Ctx = { auth: inlineToken ? (getToken() ?? "$SPAMLOG_TOKEN") : "$SPAMLOG_TOKEN", jq, calls: calls.data ?? [], entities };

  const start = (w: Wizard) => {
    const initial: Values = {};
    for (const f of w.fields) if (f.initial !== undefined) initial[f.key] = f.initial;
    setWizard(w);
    setValues(initial);
    setStep(0);
    setError(null);
    setCommand(null);
  };

  const validate = (f: Field): string | null => {
    const v = (values[f.key] ?? "").trim();
    if (f.kind === "call" || f.kind === "company") return v ? null : "Pick one.";
    if (!v && !f.optional) return "This one's needed.";
    return f.check ? f.check(values[f.key] ?? "") : null;
  };

  const next = () => {
    if (!wizard || !field) return;
    const problem = validate(field);
    setError(problem);
    if (problem) return;
    if (step < steps.length - 1) setStep(step + 1);
    else setCommand(wizard.build(values, ctx));
  };

  // Rebuild when a toggle flips, so the shown command matches it.
  useEffect(() => {
    if (command && wizard) setCommand(wizard.build(values, ctx));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inlineToken, jq]);

  return (
    <section className="page page-wide demo">
      <h1>Curl Wizard</h1>
      <p className="muted lede">
        Builds a curl command for the API. Nothing here changes any data; paste the command into a terminal to do it.
      </p>

      <div className="demo-actions">
        {WIZARDS.map((w) => (
          <button key={w.id} type="button" className={wizard?.id === w.id ? "secondary active" : "secondary"} onClick={() => start(w)}>
            {w.label}
          </button>
        ))}
      </div>

      {wizard && field ? (
        <form
          className="wizard"
          onSubmit={(e) => {
            e.preventDefault();
            next();
          }}
        >
          <header className="wizard-head">
            <span>{wizard.label}</span>
            <span className="muted">
              Step {step + 1} of {steps.length}
            </span>
          </header>
          <div className="wizard-body">
            <h2>{field.title}</h2>
            {field.help ? <p className="muted">{field.help}</p> : null}
            <FieldInput
              key={`${wizard.id}:${field.key}`}
              field={field}
              value={values[field.key] ?? ""}
              onChange={(v) => {
                setValues({ ...values, [field.key]: v });
                setError(null);
                setCommand(null);
              }}
              calls={calls.data ?? []}
              entities={entities}
            />
            {field.preview && values[field.key] ? <p className="wizard-preview">{field.preview(values[field.key]!) ?? ""}</p> : null}
            {error ? <p className="wizard-error">{error}</p> : null}
          </div>
          <footer className="wizard-foot">
            <button type="button" className="link" onClick={() => (setWizard(null), setCommand(null))}>
              Cancel
            </button>
            <span className="top-gap" />
            <button type="button" className="secondary" disabled={step === 0} onClick={() => (setStep(step - 1), setError(null))}>
              &lt; Back
            </button>
            <button type="submit">{step < steps.length - 1 ? "Next >" : "Finish"}</button>
          </footer>
        </form>
      ) : null}

      <Terminal command={command} inlineToken={inlineToken} onInlineToken={setInlineToken} jq={jq} onJq={setJq} />
    </section>
  );
}

function FieldInput(props: {
  field: Field;
  value: string;
  onChange: (v: string) => void;
  calls: Call[];
  entities: Entity[];
}) {
  const { field, value, onChange } = props;
  const ref = useRef<HTMLInputElement & HTMLSelectElement>(null);
  useEffect(() => ref.current?.focus(), []);

  if (field.kind === "choice") {
    return (
      <div className="wizard-choices">
        {field.choices!.map(([v, label]) => (
          <label key={v} className="toggle">
            <input type="radio" name={field.key} checked={value === v} onChange={() => onChange(v)} /> {label}
          </label>
        ))}
      </div>
    );
  }
  if (field.kind === "call") {
    return (
      <select ref={ref} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a call…</option>
        {props.calls.map((c) => (
          <option key={c.id} value={c.id}>
            {callTime(c)} · {displayedNumber(c)} · {c.notes.slice(0, 40) || "no notes"}
          </option>
        ))}
      </select>
    );
  }
  if (field.kind === "file") {
    return (
      <input
        ref={ref}
        type="file"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (!file) return onChange("");
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
          const sha256 = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
          onChange(JSON.stringify({ name: file.name, size: file.size, type: file.type, sha256 } satisfies PickedFile));
        }}
      />
    );
  }
  if (field.kind === "company") {
    return (
      <select ref={ref} value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a company…</option>
        {props.entities.map((e) => (
          <option key={e.id} value={e.id}>{e.display_name}</option>
        ))}
      </select>
    );
  }
  return (
    <div className="wizard-text">
      <input ref={ref} value={value} onChange={(e) => onChange(e.target.value)} spellCheck={false} />
      {field.fill ? (
        <button type="button" className="secondary" onClick={() => onChange(field.fill!.make())}>
          {field.fill.label}
        </button>
      ) : null}
    </div>
  );
}

function Terminal(props: {
  command: string | null;
  inlineToken: boolean;
  onInlineToken: (v: boolean) => void;
  jq: boolean;
  onJq: (v: boolean) => void;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!props.command) return;
    await navigator.clipboard.writeText(props.command);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="terminal">
      <div className="terminal-bar">
        <span>zsh</span>
        <label className="toggle">
          <input type="checkbox" checked={props.inlineToken} onChange={(e) => props.onInlineToken(e.target.checked)} /> Include my token
        </label>
        <label className="toggle">
          <input type="checkbox" checked={props.jq} onChange={(e) => props.onJq(e.target.checked)} /> Pipe through jq
        </label>
        <span className="top-gap" />
        <button type="button" className="terminal-copy" disabled={!props.command} onClick={copy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="terminal-body">
        {props.command ?? (props.inlineToken ? "# Pick something above and finish the wizard." : "# Pick something above and finish the wizard.\n# Commands use $SPAMLOG_TOKEN: run `source .env` in the repo first.")}
      </pre>
    </div>
  );
}
