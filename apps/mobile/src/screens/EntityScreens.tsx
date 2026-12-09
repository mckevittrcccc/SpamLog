import { Alert } from "react-native";
import { normalizeDisplayedNumber } from "@spamlog/domain";
import { deleteEntity } from "../data/purge";
import { findingsOf } from "../data/repo";
import { useData, useNav } from "../nav";
import { Badge, Button, Card, Empty, Loading, Row, Screen, Section, T } from "../ui/components";
import { ENTITY_KIND_LABEL, formatNumber } from "../ui/format";
import { font } from "../ui/theme";
import { CallRowCard } from "./parts";

export function EntitiesScreen() {
  const nav = useNav();
  const { snapshot: s } = useData();
  if (!s) return <Loading />;

  const counts = new Map<string, { verified: number; tentative: number }>();
  for (const a of s.attributions.values()) {
    if (a.state !== "verified" && a.state !== "tentative") continue;
    const c = counts.get(a.entity_ids[0]!) ?? { verified: 0, tentative: 0 };
    c[a.state] += 1;
    counts.set(a.entity_ids[0]!, c);
  }
  const list = s.entities
    .filter((e) => !e.merged_into_id)
    .map((e) => ({ e, c: counts.get(e.id) ?? { verified: 0, tentative: 0 } }))
    .sort((x, y) => y.c.verified + y.c.tentative - (x.c.verified + x.c.tentative) || x.e.display_name.localeCompare(y.e.display_name));

  return (
    <Screen title="Companies" onBack={nav.back}>
      {list.length === 0 ? <Empty text="No companies yet. They are added from a report." /> : null}
      {list.map(({ e, c }) => (
        <Card key={e.id} onPress={() => nav.push({ name: "entity", id: e.id })}>
          <Row style={{ justifyContent: "space-between" }}>
            <T bold>{e.display_name}</T>
            <T muted size={font.small}>{`${c.verified + c.tentative} call${c.verified + c.tentative === 1 ? "" : "s"}`}</T>
          </Row>
          <T muted size={font.small}>{`${ENTITY_KIND_LABEL[e.kind]} · ${c.verified} verified · ${c.tentative} tentative`}</T>
        </Card>
      ))}
    </Screen>
  );
}

export function EntityScreen(props: { id: string }) {
  const nav = useNav();
  const { snapshot: s, refresh } = useData();
  if (!s) return <Loading />;
  const e = s.entityById.get(props.id);
  if (!e) {
    return (
      <Screen title="Company" onBack={nav.back}>
        <Empty text="Not found." />
      </Screen>
    );
  }

  const calls = s.calls.filter((c) => s.attributions.get(c.id)?.entity_ids.includes(e.id));
  const aliases = s.aliases.filter((a) => a.entity_id === e.id);
  const numbers = new Map<string, number>();
  const callIds = new Set(calls.map((c) => c.id));
  for (const n of s.callNumbers) {
    if (!callIds.has(n.call_id)) continue;
    const norm = normalizeDisplayedNumber(n.raw_display);
    const key = norm.kind === "number" ? norm.e164 : n.raw_display;
    numbers.set(key, (numbers.get(key) ?? 0) + 1);
  }
  const finding = findingsOf(s).find((f) => f.entity_id === e.id);

  const remove = () =>
    Alert.alert(
      "Delete this company?",
      `Every link to it is deleted. ${calls.length} call${calls.length === 1 ? "" : "s"} become unattributed; the calls stay.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            try {
              await deleteEntity(e.id);
              nav.back();
              await refresh();
            } catch (err) {
              Alert.alert("Not deleted", (err as Error).message);
            }
          },
        },
      ],
    );

  return (
    <Screen title={e.display_name} onBack={nav.back}>
      <Card>
        <T muted size={font.small}>{`${ENTITY_KIND_LABEL[e.kind]}${e.provisional ? " · provisional" : ""}`}</T>
        {aliases.length > 0 ? <T>{`Also called: ${aliases.map((a) => a.alias).join(", ")}`}</T> : null}
      </Card>

      {finding ? (
        <Card onPress={() => nav.push({ name: "finding", key: finding.subject_key })}>
          <Row>
            <Badge label="Repeated contact" tone="info" />
            <T>{finding.facts[0]}</T>
          </Row>
        </Card>
      ) : null}

      <Section title="Numbers seen on its calls">
        {numbers.size === 0 ? <Empty text="None recorded." /> : null}
        {[...numbers.entries()].map(([n, count]) => (
          <T key={n}>{`${formatNumber(n)} · ${count} call${count === 1 ? "" : "s"}`}</T>
        ))}
      </Section>

      <Section title="Calls" aside={String(calls.length)}>
        {calls.length === 0 ? <Empty text="No calls currently linked." /> : null}
        {calls.map((c) => (
          <CallRowCard key={c.id} call={c} snapshot={s} onPress={() => nav.push({ name: "call", id: c.id })} />
        ))}
      </Section>

      <Button kind="danger" label="Delete company" onPress={remove} />
    </Screen>
  );
}
