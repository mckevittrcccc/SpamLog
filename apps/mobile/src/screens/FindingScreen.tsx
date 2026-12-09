import { findingsOf, REPEAT_THRESHOLD } from "../data/repo";
import { useData, useNav } from "../nav";
import { Badge, Button, Card, Empty, Loading, Screen, Section, T } from "../ui/components";
import { OBSERVATION_LABEL } from "../ui/format";
import { font } from "../ui/theme";
import { CallRowCard } from "./parts";

export function FindingScreen(props: { findingKey: string }) {
  const nav = useNav();
  const { snapshot: s } = useData();
  if (!s) return <Loading />;
  const f = findingsOf(s).find((x) => x.subject_key === props.findingKey);
  if (!f) {
    return (
      <Screen title="Pattern" onBack={nav.back}>
        <Empty text="This pattern is no longer supported by the current records." />
      </Screen>
    );
  }
  const entity = s.entityById.get(f.entity_id);
  const callIds = f.support.filter((r) => r.type === "call").map((r) => r.id);
  const observationIds = new Set(f.support.filter((r) => r.type === "observation").map((r) => r.id));
  const dnc = s.observations.filter((o) => observationIds.has(o.id));

  return (
    <Screen title="Repeated contact" onBack={nav.back}>
      <Card onPress={() => nav.push({ name: "entity", id: f.entity_id })}>
        <T size={font.heading} bold>
          {entity?.display_name ?? "Unknown"}
        </T>
        <T muted size={font.small}>{`Shown when ${REPEAT_THRESHOLD} or more calls are linked to one company. This is a review reminder, not a finding about the company.`}</T>
      </Card>

      <Section title="Recorded">
        {f.facts.map((line) => (
          <T key={line}>{line}</T>
        ))}
      </Section>

      {f.inferences.length > 0 ? (
        <Section title="Uncertain">
          {f.inferences.map((line) => (
            <T key={line}>{line}</T>
          ))}
        </Section>
      ) : null}

      <Section title="Suggested next step">
        <T>{f.suggested_action}</T>
      </Section>

      {dnc.length > 0 ? (
        <Section title="Do-not-call request">
          {dnc.map((o) => (
            <Card key={o.id} onPress={() => o.call_id && nav.push({ name: "call", id: o.call_id })}>
              <Badge label={OBSERVATION_LABEL[o.kind]} tone="info" />
            </Card>
          ))}
        </Section>
      ) : null}

      <Section title="Supporting calls" aside={String(callIds.length)}>
        {callIds.map((id) => {
          const c = s.calls.find((x) => x.id === id);
          return c ? <CallRowCard key={id} call={c} snapshot={s} onPress={() => nav.push({ name: "call", id })} /> : null;
        })}
      </Section>

      <Button kind="ghost" label="Open company" onPress={() => nav.push({ name: "entity", id: f.entity_id })} />
    </Screen>
  );
}
