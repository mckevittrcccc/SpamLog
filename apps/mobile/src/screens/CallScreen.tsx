import { Alert, View } from "react-native";
import { supersededIds } from "@spamlog/domain";
import { deleteCall, deleteEvidence } from "../data/purge";
import { activeObservationsForCall, evidenceForCall, setIntakeStep } from "../data/repo";
import { useData, useNav } from "../nav";
import { Badge, Button, Card, Empty, KeyValue, Loading, Row, Screen, Section, T } from "../ui/components";
import {
  OBSERVATION_LABEL,
  assertionLabel,
  formatBytes,
  formatNumber,
  formatOutcome,
  formatTimestamp,
  formatWhen,
  preservationOf,
} from "../ui/format";
import { font, space } from "../ui/theme";
import { BeforeDncNote, CompanyNames, displayedNumber } from "./parts";

export function CallScreen(props: { id: string }) {
  const nav = useNav();
  const { snapshot: s, refresh } = useData();
  const call = s?.calls.find((c) => c.id === props.id);
  if (!s) return <Loading />;
  if (!call) {
    return (
      <Screen title="Report" onBack={nav.back}>
        <Empty text="This report no longer exists." />
      </Screen>
    );
  }

  const attribution = s.attributions.get(call.id);
  const observations = activeObservationsForCall(s, call.id);
  const files = evidenceForCall(s, call.id);
  const callback = s.callNumbers.find((n) => n.call_id === call.id && n.role === "callback_given");
  const history = s.assertions.filter((a) => a.subject_call_id === call.id);
  const replaced = supersededIds(history);

  const edit = async () => {
    await setIntakeStep(call.id, 0);
    await refresh();
    nav.push({ name: "intake", callId: call.id });
  };

  const removeCall = () =>
    Alert.alert("Delete this report?", "Its notes, company links and files are deleted from this phone. Companies stay.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          try {
            await deleteCall(call.id);
            nav.back();
            await refresh();
          } catch (e) {
            Alert.alert("Not deleted", (e as Error).message);
          }
        },
      },
    ]);

  const removeFile = (id: string, name: string) =>
    Alert.alert("Delete this file?", `${name} and its record are deleted from this phone.`, [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: async () => {
          try {
            await deleteEvidence(id);
            await refresh();
          } catch (e) {
            Alert.alert("Not deleted", (e as Error).message);
          }
        },
      },
    ]);

  return (
    <Screen title="Report" onBack={nav.back} right={<Button kind="ghost" label="Edit" onPress={edit} />}>
      <Card>
        <Row style={{ justifyContent: "space-between" }}>
          <T size={font.heading} bold mono>
            {formatWhen(call)}
          </T>
          <BeforeDncNote call={call} snapshot={s} />
        </Row>
        <CompanyNames attribution={attribution} snapshot={s} size={font.title} />
        <KeyValue label="Number shown" value={displayedNumber(s, call.id, call.caller_id_presented)} />
        <KeyValue label="Duration" value={formatOutcome(call)} />
        {callback ? <KeyValue label="Callback no." value={formatNumber(callback.raw_display)} /> : null}
        <KeyValue label="Entered" value={formatTimestamp(call.recorded_at)} />
      </Card>

      <Section title="Company">
        <Card>
          <Row>
            {attribution?.entity_ids.map((id) => (
              <Button key={id} kind="ghost" label={s.entityById.get(id)?.display_name ?? "Unknown"} onPress={() => nav.push({ name: "entity", id })} style={{ paddingHorizontal: 0, minHeight: 32 }} />
            ))}
          </Row>
          {history.length > 0 ? (
            <View style={{ gap: space.xs, marginTop: space.xs }}>
              <T muted size={font.small}>Why — every change kept, oldest first</T>
              {history.map((a) => (
                <T key={a.id} size={font.small} muted={replaced.has(a.id)}>
                  {`${formatTimestamp(a.created_at)} · ${assertionLabel(a)}: ${s.entityById.get(a.object_entity_id)?.display_name ?? "?"}${replaced.has(a.id) ? " (replaced)" : ""}`}
                </T>
              ))}
            </View>
          ) : null}
        </Card>
      </Section>

      <Section title="What happened">
        {observations.length === 0 && !call.notes ? <Empty text="Nothing recorded." /> : null}
        {observations.map((o) => (
          <Card key={o.id}>
            <T muted size={font.small}>{OBSERVATION_LABEL[o.kind]}</T>
            {o.value ? <T>{o.value}</T> : null}
            {o.content ? <T>{o.content}</T> : null}
          </Card>
        ))}
        {call.notes ? (
          <Card>
            <T muted size={font.small}>Notes</T>
            <T>{call.notes}</T>
          </Card>
        ) : null}
      </Section>

      <Section title="Evidence">
        {files.length === 0 ? <Empty text="No files." /> : null}
        {files.map((e) => {
          const p = preservationOf(e);
          return (
            <Card key={e.id}>
              <Row style={{ justifyContent: "space-between" }}>
                <T bold>{e.original_filename ?? "Unnamed file"}</T>
                <Badge label={p.label} tone={p.tone} />
              </Row>
              <T muted size={font.small}>{`${formatBytes(e.size_bytes)} · imported ${formatTimestamp(e.imported_at)}`}</T>
              <T mono size={11}>{e.sha256}</T>
              <Button kind="danger" label="Delete file" onPress={() => removeFile(e.id, e.original_filename ?? "This file")} style={{ alignSelf: "flex-start", minHeight: 36, marginTop: space.xs }} />
            </Card>
          );
        })}
      </Section>

      <Button kind="danger" label="Delete report" onPress={removeCall} />
    </Screen>
  );
}
