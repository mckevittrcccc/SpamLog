import { useState } from "react";
import { Alert, View } from "react-native";
import { isAtRisk } from "@spamlog/domain";
import { addMockData } from "../data/mock";
import { flushAll, flushMock } from "../data/purge";
import { callsMissingRecording, createDraftCall, findingsOf } from "../data/repo";
import { useData, useNav } from "../nav";
import { Badge, Button, Card, Empty, Loading, Row, Screen, Section, T } from "../ui/components";
import { formatWhen, preservationOf } from "../ui/format";
import { font, space } from "../ui/theme";
import { CallRowCard } from "./parts";

export function HomeScreen() {
  const nav = useNav();
  const { snapshot: s, refresh, error } = useData();
  const [starting, setStarting] = useState(false);
  const [devBusy, setDevBusy] = useState<"mock" | "flush" | null>(null);

  if (!s) return error ? <Screen title="SpamLog"><T>{error}</T></Screen> : <Loading />;

  const start = async () => {
    setStarting(true);
    try {
      const id = await createDraftCall();
      await refresh();
      nav.push({ name: "intake", callId: id });
    } catch (e) {
      Alert.alert("Could not start a report", (e as Error).message);
    } finally {
      setStarting(false);
    }
  };

  const runDev = async (which: "mock" | "flush", fn: () => Promise<void>) => {
    setDevBusy(which);
    try {
      await fn();
    } catch (e) {
      Alert.alert(which === "mock" ? "Mock data failed" : "Flush failed", (e as Error).message);
    } finally {
      await refresh();
      setDevBusy(null);
    }
  };

  const flush = () => {
    const mockCalls = s.calls.filter((c) => s.mockIds.has(c.id)).length;
    const ownCalls = s.calls.length - mockCalls;
    const ownFiles = s.evidence.filter((e) => !e.source_metadata.includes('"mock":true')).length;
    const deleteAll = () => runDev("flush", flushAll);
    Alert.alert("Flush data", `${mockCalls} mock reports · ${ownCalls} other reports`, [
      { text: "Cancel", style: "cancel" },
      { text: "Mock only", onPress: () => runDev("flush", flushMock) },
      {
        text: "Delete all",
        style: "destructive",
        onPress: () =>
          ownCalls + ownFiles === 0
            ? deleteAll()
            : Alert.alert(
                "Delete everything?",
                `${ownCalls} report${ownCalls === 1 ? "" : "s"} and ${ownFiles} file${ownFiles === 1 ? "" : "s"} you entered yourself will be deleted from this phone. This can't be undone.`,
                [
                  { text: "Cancel", style: "cancel" },
                  { text: "Delete all", style: "destructive", onPress: deleteAll },
                ],
              ),
      },
    ]);
  };

  const drafts = s.calls.filter((c) => c.intake_status === "draft");
  const reports = s.calls.filter((c) => c.intake_status === "complete");
  const phoneOnly = s.evidence.filter((e) => isAtRisk(preservationOf(e).state));
  const missing = callsMissingRecording(s);
  const findings = findingsOf(s);
  const unattributed = reports.filter((c) => s.attributions.get(c.id)?.state === "unattributed").length;

  return (
    <Screen
      title="SpamLog"
      right={
        <Row>
          <Button kind="ghost" label="Companies" onPress={() => nav.push({ name: "entities" })} style={{ paddingHorizontal: space.sm }} />
          <Button kind="ghost" label={s.unsynced > 0 ? `Sync · ${s.unsynced}` : "Sync"} onPress={() => nav.push({ name: "sync" })} style={{ paddingHorizontal: space.sm }} />
        </Row>
      }
    >
      <Button big kind="primary" label="I got a spam call" onPress={start} disabled={starting} />

      {drafts.length > 0 ? (
        <Section title="Unfinished reports">
          {drafts.map((c) => (
            <Card key={c.id} onPress={() => nav.push({ name: "intake", callId: c.id })}>
              <T bold>{formatWhen(c)}</T>
              <T muted size={font.small}>Draft — tap to continue</T>
            </Card>
          ))}
        </Section>
      ) : null}

      <Section title="Needs attention">
        {phoneOnly.length === 0 && missing.length === 0 && findings.length === 0 ? <Empty text="Nothing right now." /> : null}

        {phoneOnly.length > 0 ? (
          <Card>
            <Row>
              <Badge label="Preservation" tone="danger" />
              <T bold>{phoneOnly.length === 1 ? "1 file is only on this phone" : `${phoneOnly.length} files are only on this phone`}</T>
            </Row>
            <T muted size={font.small}>Server upload is not set up yet. Losing the phone loses these copies.</T>
          </Card>
        ) : null}

        {findings.map((f) => {
          const entity = s.entityById.get(f.entity_id);
          return (
            <Card key={f.subject_key} onPress={() => nav.push({ name: "finding", key: f.subject_key })}>
              <Row>
                <Badge label="Repeated contact" tone="info" />
                <T bold>{entity?.display_name ?? "Unknown entity"}</T>
              </Row>
              {f.facts.map((line) => (
                <T key={line} muted size={font.small}>
                  {line}
                </T>
              ))}
            </Card>
          );
        })}

        {missing.length > 0 ? (
          <Card>
            <Row>
              <Badge label="Missing recording" tone="warn" />
              <T bold>{missing.length === 1 ? "1 answered call has no recording" : `${missing.length} answered calls have no recording`}</T>
            </Row>
            <View style={{ gap: space.xs }}>
              {missing.slice(0, 5).map((c) => (
                <Button key={c.id} kind="ghost" label={formatWhen(c)} onPress={() => nav.push({ name: "call", id: c.id })} style={{ alignItems: "flex-start", paddingHorizontal: 0, minHeight: 32 }} />
              ))}
            </View>
          </Card>
        ) : null}
      </Section>

      <Section
        title="Reports"
        aside={reports.length > 0 ? `${reports.length} documented · ${unattributed} unattributed` : undefined}
      >
        {reports.length === 0 ? <Empty text="No reports yet." /> : null}
        {reports.map((c) => (
          <CallRowCard key={c.id} call={c} snapshot={s} onPress={() => nav.push({ name: "call", id: c.id })} />
        ))}
      </Section>

      <Section title="Developer">
        <Row>
          <Button
            kind="dev"
            label={devBusy === "mock" ? "Generating…" : "Mock data"}
            onPress={() => runDev("mock", addMockData)}
            disabled={devBusy !== null}
            style={{ flex: 1 }}
          />
          <Button
            kind="dev"
            label={devBusy === "flush" ? "Flushing…" : "Flush data"}
            onPress={flush}
            disabled={devBusy !== null}
            style={{ flex: 1 }}
          />
        </Row>
      </Section>
    </Screen>
  );
}
