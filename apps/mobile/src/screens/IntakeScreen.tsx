import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, View } from "react-native";
import {
  EntityKind,
  isResponsibilityAssertion,
  normalizeDisplayedNumber,
  supersededIds,
  type AnsweredState,
} from "@spamlog/domain";
import {
  activeObservationsForCall,
  addAlias,
  createEntity,
  evidenceForCall,
  getCall,
  importEvidence,
  modeOf,
  setAnswered,
  setAttribution,
  setCallNumber,
  setIntakeStep,
  setObservation,
  setOccurred,
  updateCall,
  type AttributionMode,
  type CallRow,
  type Snapshot,
} from "../data/repo";
import { deleteCall, deleteEvidence } from "../data/purge";
import { useData, useNav } from "../nav";
import { Badge, Button, Card, Choice, Field, KeyValue, Loading, Question, Row, Screen, T, Toggle } from "../ui/components";
import { ENTITY_KIND_LABEL, formatOutcome, formatBytes, formatWhen, preservationOf, shortHash } from "../ui/format";
import { font, space, useTheme } from "../ui/theme";
import { displayedNumber } from "./parts";

type StepId = "when" | "number" | "answered" | "claimed" | "details" | "recording" | "company" | "done";
const ALL_STEPS: StepId[] = ["when", "number", "answered", "claimed", "details", "recording", "company", "done"];

function stepsFor(answered: AnsweredState): StepId[] {
  return answered === "missed" ? ALL_STEPS.filter((s) => s !== "claimed" && s !== "details" && s !== "recording") : ALL_STEPS;
}

/** Each step registers a commit function; Next runs it before moving on. */
type Commit = () => Promise<void>;
type StepProps = { call: CallRow; s: Snapshot; bind: (fn: Commit) => void; shared: Shared };
type Shared = { suggestedEntityId: string | null; setSuggestedEntityId: (id: string | null) => void };

export function IntakeScreen(props: { callId: string }) {
  const nav = useNav();
  const { snapshot: s, refresh } = useData();
  const call = s?.calls.find((c) => c.id === props.callId);
  const [stepIndex, setStepIndex] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [suggestedEntityId, setSuggestedEntityId] = useState<string | null>(null);
  const commitRef = useRef<Commit>(async () => {});

  useEffect(() => {
    if (call && stepIndex === null) setStepIndex(Math.min(call.local_intake_step, stepsFor(call.answered).length - 1));
  }, [call, stepIndex]);

  if (!s || !call || stepIndex === null) return <Loading />;

  const steps = stepsFor(call.answered);
  const index = Math.min(stepIndex, steps.length - 1);
  const step = steps[index]!;
  const bind = (fn: Commit) => {
    commitRef.current = fn;
  };

  const run = async (after: (nextSteps: StepId[]) => Promise<void> | void) => {
    setBusy(true);
    try {
      await commitRef.current();
      await refresh();
      await after(steps);
    } catch (e) {
      Alert.alert("Not saved", (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const next = () =>
    run(async () => {
      // The answered step may change which steps apply; recompute from the saved row.
      const fresh = await getCall(call.id);
      const nextSteps = stepsFor(fresh?.answered ?? call.answered);
      const target = Math.min(nextSteps.indexOf(step) + 1, nextSteps.length - 1);
      await setIntakeStep(call.id, target);
      setStepIndex(target);
    });

  const back = () => {
    if (index === 0) return nav.back();
    void setIntakeStep(call.id, index - 1);
    setStepIndex(index - 1);
  };

  const saveAndExit = () => run(async () => {
    await setIntakeStep(call.id, index);
    nav.home();
  });

  const finish = () =>
    run(async () => {
      await updateCall(call.id, { intake_status: "complete" });
      await setIntakeStep(call.id, 0);
      await refresh();
      nav.replace({ name: "call", id: call.id });
    });

  const discard = () =>
    Alert.alert("Discard this draft?", "Everything entered for it, including imported files, is deleted.", [
      { text: "Keep", style: "cancel" },
      {
        text: "Discard",
        style: "destructive",
        onPress: async () => {
          try {
            await deleteCall(call.id);
            await refresh();
            nav.home();
          } catch (e) {
            Alert.alert("Not discarded", (e as Error).message);
          }
        },
      },
    ]);

  const shared: Shared = { suggestedEntityId, setSuggestedEntityId };
  const stepProps: StepProps = { call, s, bind, shared };
  const isDraft = call.intake_status === "draft";

  return (
    <Screen
      title={isDraft ? `Report · ${index + 1} of ${steps.length}` : `Edit report · ${index + 1} of ${steps.length}`}
      onBack={back}
      right={isDraft ? <Button kind="ghost" label="Discard" onPress={discard} /> : undefined}
      footer={
        <>
          <Button label="Save & exit" onPress={saveAndExit} disabled={busy} style={{ flex: 1 }} />
          {step === "done" ? (
            <Button kind="primary" label={isDraft ? "Finish" : "Save"} onPress={finish} disabled={busy} style={{ flex: 1 }} />
          ) : (
            <Button kind="primary" label="Next" onPress={next} disabled={busy} style={{ flex: 1 }} />
          )}
        </>
      }
    >
      {step === "when" ? <WhenStep key={step} {...stepProps} /> : null}
      {step === "number" ? <NumberStep key={step} {...stepProps} /> : null}
      {step === "answered" ? <AnsweredStep key={step} {...stepProps} /> : null}
      {step === "claimed" ? <ClaimedStep key={step} {...stepProps} /> : null}
      {step === "details" ? <DetailsStep key={step} {...stepProps} /> : null}
      {step === "recording" ? <RecordingStep key={step} {...stepProps} /> : null}
      {step === "company" ? <CompanyStep key={step} {...stepProps} /> : null}
      {step === "done" ? <DoneStep key={step} {...stepProps} /> : null}
    </Screen>
  );
}

// ---------------------------------------------------------------------------

type WhenChoice = "now" | "m5" | "m15" | "m60" | "typed" | "unknown";
const WHEN_OPTIONS: { value: WhenChoice; label: string }[] = [
  { value: "now", label: "Just now" },
  { value: "m5", label: "About 5 minutes ago" },
  { value: "m15", label: "About 15 minutes ago" },
  { value: "m60", label: "About an hour ago" },
  { value: "typed", label: "Earlier — I'll type it" },
  { value: "unknown", label: "I don't know" },
];

const pad = (n: number) => String(n).padStart(2, "0");
function toLocalInput(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function parseLocalInput(text: string): Date | null {
  const m = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})\s*$/.exec(text);
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  const date = new Date(y, mo - 1, d, h, mi);
  return date.getMonth() === mo - 1 && h < 24 && mi < 60 ? date : null;
}

function WhenStep({ call, bind }: StepProps) {
  const theme = useTheme();
  const known = call.occurred_at !== null;
  const answeredBefore = call.local_intake_step > 0 || call.intake_status === "complete";
  const [choice, setChoice] = useState<WhenChoice>(known ? "typed" : answeredBefore ? "unknown" : "now");
  const [text, setText] = useState(known ? toLocalInput(new Date(call.occurred_at!)) : toLocalInput(new Date()));
  const [exact, setExact] = useState(call.occurred_precision !== "approximate");
  const typed = parseLocalInput(text);

  bind(async () => {
    const minutes = { now: 0, m5: 5, m15: 15, m60: 60 } as const;
    if (choice === "unknown") return setOccurred(call.id, null, "unknown");
    if (choice === "typed") {
      if (!typed) throw new Error("Enter the time as YYYY-MM-DD HH:MM, or pick another option.");
      if (typed.getTime() > Date.now() + 60_000) throw new Error("That time is in the future.");
      return setOccurred(call.id, typed, exact ? "exact" : "approximate");
    }
    return setOccurred(call.id, new Date(Date.now() - minutes[choice] * 60_000), "approximate");
  });

  return (
    <>
      <Question title="When did the call happen?" />
      <Choice options={WHEN_OPTIONS} value={choice} onChange={setChoice} />
      {choice === "typed" ? (
        <View style={{ gap: space.sm }}>
          <Field label="Date and time (YYYY-MM-DD HH:MM)" value={text} onChangeText={setText} autoCorrect={false} keyboardType="numbers-and-punctuation" />
          {!typed ? <T color={theme.danger} size={font.small}>Not a valid date and time.</T> : null}
          <Toggle label="This is the exact time" value={exact} onChange={setExact} />
        </View>
      ) : null}
    </>
  );
}

function NumberStep({ call, s, bind }: StepProps) {
  const current = s.callNumbers.find((n) => n.call_id === call.id && n.role === "displayed");
  const [withheld, setWithheld] = useState(!current && call.caller_id_presented === "no");
  const [text, setText] = useState(current?.raw_display ?? "");
  const normalized = text.trim() ? normalizeDisplayedNumber(text) : null;

  const seenBefore = useMemo(() => {
    if (normalized?.kind !== "number") return 0;
    return new Set(
      s.callNumbers
        .filter((n) => n.call_id !== call.id)
        .filter((n) => {
          const o = normalizeDisplayedNumber(n.raw_display);
          return o.kind === "number" && o.e164 === normalized.e164;
        })
        .map((n) => n.call_id),
    ).size;
  }, [normalized, s.callNumbers, call.id]);

  bind(() => setCallNumber(call.id, "displayed", withheld ? null : text));

  return (
    <>
      <Question title="What number showed on your phone?" hint="Copy it from your call log. Caller ID can be faked; this records what was displayed." />
      <Toggle label="No caller ID was shown" value={withheld} onChange={setWithheld} />
      {!withheld ? (
        <View style={{ gap: space.sm }}>
          <Field value={text} onChangeText={setText} placeholder="(214) 555-0100" keyboardType="phone-pad" autoCorrect={false} />
          {normalized ? (
            <T muted size={font.small}>
              {normalized.kind === "number" ? `Stored as ${normalized.e164}` : "Not a phone number format; kept exactly as typed."}
            </T>
          ) : null}
          {seenBefore > 0 ? <Badge tone="info" label={`Shown on ${seenBefore} other report${seenBefore === 1 ? "" : "s"}`} /> : null}
        </View>
      ) : null}
    </>
  );
}

const ANSWERED_OPTIONS: { value: AnsweredState; label: string }[] = [
  { value: "answered", label: "Yes, I answered" },
  { value: "voicemail", label: "They left a voicemail" },
  { value: "missed", label: "No, I missed it" },
  { value: "unknown", label: "Not sure" },
];

function AnsweredStep({ call, bind }: StepProps) {
  const [value, setValue] = useState<AnsweredState>(call.answered);
  bind(() => setAnswered(call.id, value));
  return (
    <>
      <Question title="Did you answer?" />
      <Choice options={ANSWERED_OPTIONS} value={value} onChange={setValue} />
    </>
  );
}

function ClaimedStep({ call, s, bind, shared }: StepProps) {
  const existing = activeObservationsForCall(s, call.id).find((o) => o.kind === "claimed_company_name");
  const [text, setText] = useState(existing?.value ?? "");
  const query = text.trim().toLowerCase();

  const suggestions = useMemo(() => {
    if (query.length < 2) return [];
    const hits = new Map<string, string>();
    for (const e of s.entities) {
      if (e.merged_into_id) continue;
      if (e.display_name.toLowerCase().includes(query)) hits.set(e.id, e.display_name);
    }
    for (const a of s.aliases) {
      if (a.alias.toLowerCase().includes(query) && !hits.has(a.entity_id)) {
        const e = s.entityById.get(a.entity_id);
        if (e) hits.set(e.id, `${e.display_name} (as “${a.alias}”)`);
      }
    }
    return [...hits.entries()].slice(0, 5);
  }, [query, s]);

  bind(async () => {
    const value = text.trim();
    await setObservation(call.id, "claimed_company_name", value.length > 0, value || null);
  });

  return (
    <>
      <Question title="Who did they say they were?" hint="The company or name the caller gave. Leave blank if they didn't say." />
      <Field value={text} onChangeText={(v) => { setText(v); shared.setSuggestedEntityId(null); }} placeholder="Company name" autoCapitalize="words" />
      {suggestions.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <T muted size={font.small}>Already in SpamLog</T>
          {suggestions.map(([id, label]) => (
            <Card key={id} onPress={() => { const e = s.entityById.get(id); if (e) setText(e.display_name); shared.setSuggestedEntityId(id); }}>
              <Row style={{ justifyContent: "space-between" }}>
                <T>{label}</T>
                {shared.suggestedEntityId === id ? <Badge label="Selected" tone="info" /> : null}
              </Row>
            </Card>
          ))}
        </View>
      ) : null}
    </>
  );
}

function DetailsStep({ call, s, bind }: StepProps) {
  const active = activeObservationsForCall(s, call.id);
  const has = (k: string) => active.some((o) => o.kind === k);
  const callback = s.callNumbers.find((n) => n.call_id === call.id && n.role === "callback_given");
  const [dnc, setDnc] = useState(has("requested_no_further_calls"));
  const [followUp, setFollowUp] = useState(has("promised_follow_up"));
  const [gaveCallback, setGaveCallback] = useState(!!callback);
  const [callbackText, setCallbackText] = useState(callback?.raw_display ?? "");
  const [minutes, setMinutes] = useState(call.duration_seconds !== null ? String(Math.round((call.duration_seconds / 60) * 10) / 10) : "");
  const [notes, setNotes] = useState(call.notes);

  bind(async () => {
    const mins = minutes.trim() ? Number(minutes.replace(",", ".")) : null;
    if (mins !== null && (!Number.isFinite(mins) || mins < 0)) throw new Error("Length must be a number of minutes.");
    await setObservation(call.id, "requested_no_further_calls", dnc);
    await setObservation(call.id, "promised_follow_up", followUp);
    const cb = gaveCallback ? callbackText.trim() : "";
    await setCallNumber(call.id, "callback_given", cb);
    await setObservation(call.id, "callback_number_given", cb.length > 0, cb || null);
    await updateCall(call.id, { notes, duration_seconds: mins === null ? null : Math.round(mins * 60) });
  });

  return (
    <>
      <Question title="What happened?" hint="Tick only what actually happened." />
      <Toggle label="I asked them to stop calling" value={dnc} onChange={setDnc} />
      <Toggle label="They said they'd call back" value={followUp} onChange={setFollowUp} />
      <Toggle label="They gave a callback number" value={gaveCallback} onChange={setGaveCallback} />
      {gaveCallback ? <Field label="Callback number" value={callbackText} onChangeText={setCallbackText} keyboardType="phone-pad" /> : null}
      <Field label="Call length in minutes (optional)" value={minutes} onChangeText={setMinutes} keyboardType="decimal-pad" />
      <Field label="Notes" value={notes} onChangeText={setNotes} multiline placeholder="What was said, in your words" />
    </>
  );
}

function RecordingStep({ call, s, bind }: StepProps) {
  const { refresh } = useData();
  const files = evidenceForCall(s, call.id);
  const [none, setNone] = useState(activeObservationsForCall(s, call.id).some((o) => o.kind === "recording_unavailable"));
  const [importing, setImporting] = useState(false);

  bind(async () => {
    await setObservation(call.id, "recording_unavailable", files.length === 0 && none);
  });

  const pick = async (anyFile: boolean) => {
    setImporting(true);
    try {
      const result = await importEvidence(call.id, anyFile);
      if (result) {
        setNone(false);
        await refresh();
      }
    } catch (e) {
      Alert.alert("Import failed", (e as Error).message);
    } finally {
      setImporting(false);
    }
  };

  const remove = (id: string) =>
    Alert.alert("Remove this file?", "The copy in SpamLog is deleted. The original in your files is not touched.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Remove",
        style: "destructive",
        onPress: async () => {
          try {
            await deleteEvidence(id);
            await refresh();
          } catch (e) {
            Alert.alert("Not removed", (e as Error).message);
          }
        },
      },
    ]);

  return (
    <>
      <Question
        title="Do you have a recording?"
        hint="In your recorder app, use Share or Export to save the recording to your files (Downloads works), then choose it here. The original file is not changed."
      />
      {files.map((e) => {
        const p = preservationOf(e);
        return (
          <Card key={e.id}>
            <T bold>{e.original_filename ?? "Unnamed file"}</T>
            <T muted size={font.small}>{formatBytes(e.size_bytes)} · SHA-256 {shortHash(e.sha256)}</T>
            <Badge label={p.label} tone={p.tone} />
            <Button kind="danger" label="Remove" onPress={() => remove(e.id)} disabled={importing} style={{ alignSelf: "flex-start", minHeight: 36, marginTop: space.xs }} />
          </Card>
        );
      })}
      <Button kind={files.length === 0 ? "primary" : "secondary"} label={importing ? "Importing…" : files.length === 0 ? "Choose recording" : "Add another recording"} onPress={() => pick(false)} disabled={importing} />
      <Button kind="ghost" label="Choose any other file" onPress={() => pick(true)} disabled={importing} />
      {files.length === 0 ? <Toggle label="No recording exists for this call" value={none} onChange={setNone} /> : null}
      {files.length === 0 && !none ? <T muted size={font.small}>Skipping leaves a reminder on the home screen.</T> : null}
    </>
  );
}

function CompanyStep({ call, s, bind, shared }: StepProps) {
  const claimed = activeObservationsForCall(s, call.id).find((o) => o.kind === "claimed_company_name");
  const claimedText = claimed?.value ?? "";

  const live = useMemo(() => {
    const rows = s.assertions.filter((a) => a.subject_call_id === call.id);
    const replaced = supersededIds(rows);
    return rows.filter((a) => isResponsibilityAssertion(a) && !replaced.has(a.id) && a.status !== "rejected");
  }, [s.assertions, call.id]);

  const matchByName = useMemo(() => {
    const q = claimedText.trim().toLowerCase();
    if (!q) return null;
    const e = s.entities.find((x) => !x.merged_into_id && x.display_name.toLowerCase() === q);
    if (e) return e.id;
    return s.aliases.find((a) => a.alias.toLowerCase() === q)?.entity_id ?? null;
  }, [claimedText, s]);

  const initialEntity = live[0]?.object_entity_id ?? shared.suggestedEntityId ?? matchByName;
  const [target, setTarget] = useState<string>(initialEntity ?? (claimedText ? "new" : "none"));
  const [mode, setMode] = useState<AttributionMode>(live[0] ? modeOf(live[0]) : claimedText ? "claimed" : "suspect");
  const [newName, setNewName] = useState(claimedText);
  const [newKind, setNewKind] = useState<EntityKind>("business");
  const [search, setSearch] = useState("");

  const candidates = s.entities
    .filter((e) => !e.merged_into_id)
    .filter((e) => !search.trim() || e.display_name.toLowerCase().includes(search.trim().toLowerCase()) || e.id === target)
    .slice(0, 12);

  bind(async () => {
    if (target === "none") return setAttribution(call.id, null, null);
    let entityId = target;
    if (target === "new") {
      if (!newName.trim()) throw new Error("Enter a name for the new company, or leave this unresolved.");
      entityId = await createEntity(newName, newKind);
    }
    await setAttribution(call.id, { entityId, mode }, mode === "claimed" ? (claimed?.id ?? null) : null);
    if (claimedText) await addAlias(entityId, claimedText, claimed?.id ?? null);
  });

  const modeOptions: { value: AttributionMode; label: string }[] = [
    ...(claimedText ? [{ value: "claimed" as const, label: "The caller said so" }] : []),
    { value: "suspect", label: "I suspect it" },
    { value: "verified", label: "I'm sure" },
  ];

  return (
    <>
      <Question title="Which company is behind it?" hint="Optional. Leave it unresolved if you don't know — you can link it later." />
      {live.length > 1 ? <Badge label="Currently linked to more than one company" tone="danger" /> : null}
      <Choice
        options={[{ value: "none", label: "Leave unresolved" }, { value: "new", label: "New company…" }]}
        value={target === "none" || target === "new" ? target : null}
        onChange={setTarget}
      />
      {target === "new" ? (
        <View style={{ gap: space.sm }}>
          <Field label="Name" value={newName} onChangeText={setNewName} autoCapitalize="words" />
          <Choice options={EntityKind.map((k) => ({ value: k, label: ENTITY_KIND_LABEL[k] }))} value={newKind} onChange={setNewKind} />
        </View>
      ) : null}
      {s.entities.length > 0 ? (
        <View style={{ gap: space.sm }}>
          {s.entities.length > 8 ? <Field value={search} onChangeText={setSearch} placeholder="Search companies" /> : null}
          <Choice options={candidates.map((e) => ({ value: e.id, label: e.display_name }))} value={target} onChange={setTarget} />
        </View>
      ) : null}
      {target !== "none" ? (
        <View style={{ gap: space.sm }}>
          <T bold>How do you know?</T>
          <Choice options={modeOptions} value={mode} onChange={setMode} />
        </View>
      ) : null}
    </>
  );
}

function DoneStep({ call, s, bind }: StepProps) {
  bind(async () => {});
  const active = activeObservationsForCall(s, call.id);
  const claimed = active.find((o) => o.kind === "claimed_company_name")?.value;
  const files = evidenceForCall(s, call.id);
  const a = s.attributions.get(call.id);
  const entity = (() => {
    const live = s.assertions.filter((x) => x.subject_call_id === call.id);
    const replaced = supersededIds(live);
    const current = live.find((x) => isResponsibilityAssertion(x) && !replaced.has(x.id) && x.status !== "rejected");
    return current ? s.entityById.get(current.object_entity_id)?.display_name : undefined;
  })();

  return (
    <>
      <Question title="Review" />
      <Card>
        <KeyValue label="When" value={formatWhen(call)} />
        <KeyValue label="Number" value={displayedNumber(s, call.id, call.caller_id_presented)} />
        <KeyValue label="Duration" value={formatOutcome(call)} />
        {claimed ? <KeyValue label="They said" value={claimed} /> : null}
        <KeyValue label="Recordings" value={files.length === 0 ? "None" : String(files.length)} />
        <KeyValue label="Company" value={entity ?? "Unresolved"} />
        {a && a.state === "conflicting" ? <Badge label="Conflicting attribution" tone="danger" /> : null}
      </Card>
    </>
  );
}
