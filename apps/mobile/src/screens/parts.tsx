import { View } from "react-native";
import type { CallAttribution } from "@spamlog/domain";
import type { CallRow, Snapshot } from "../data/repo";
import { evidenceForCall } from "../data/repo";
import { Card, Row, T } from "../ui/components";
import { ATTRIBUTION_LABEL, beforeDnc, formatNumber, formatOutcome, formatWhen } from "../ui/format";
import { font, useTheme } from "../ui/theme";

export function displayedNumber(s: Snapshot, callId: string, callerIdPresented: string): string {
  const n = s.callNumbers.find((x) => x.call_id === callId && x.role === "displayed");
  if (n) return formatNumber(n.raw_display);
  return callerIdPresented === "no" ? "No caller ID" : "Number not entered";
}

/** Red note on calls made before the Do Not Call registration took effect. */
export function BeforeDncNote(props: { call: Pick<CallRow, "occurred_at">; snapshot: Snapshot; size?: number }) {
  const t = useTheme();
  if (!beforeDnc(props.call, props.snapshot.registeredAt)) return null;
  return (
    <T bold size={props.size ?? font.small} color={t.danger}>
      ⚠ Before DNC
    </T>
  );
}

/** Company name(s), colored by how sure the attribution is (no word for it). */
export function CompanyNames(props: { attribution: CallAttribution | undefined; snapshot: Snapshot; size?: number }) {
  const t = useTheme();
  const a = props.attribution;
  if (!a || a.entity_ids.length === 0) return null;
  const color = a.state === "verified" ? t.good : a.state === "conflicting" ? t.danger : t.warn;
  return (
    <T size={props.size ?? font.small} color={color} accessibilityLabel={ATTRIBUTION_LABEL[a.state]}>
      {a.entity_ids.map((id) => props.snapshot.entityById.get(id)?.display_name ?? "Unknown").join(" / ")}
    </T>
  );
}

export function CallRowCard(props: { call: CallRow; snapshot: Snapshot; subtitle?: string; onPress: () => void }) {
  const { call: c, snapshot: s } = props;
  const files = evidenceForCall(s, c.id).length;
  return (
    <Card onPress={props.onPress}>
      <Row style={{ justifyContent: "space-between" }}>
        <T bold mono>
          {formatWhen(c)}
        </T>
        <BeforeDncNote call={c} snapshot={s} />
      </Row>
      <View>
        <T muted size={font.small}>
          {[displayedNumber(s, c.id, c.caller_id_presented), formatOutcome(c), files > 0 ? `${files} file${files === 1 ? "" : "s"}` : null]
            .filter(Boolean)
            .join(" · ")}
        </T>
        <CompanyNames attribution={s.attributions.get(c.id)} snapshot={s} />
        {props.subtitle ? <T size={font.small}>{props.subtitle}</T> : null}
      </View>
    </Card>
  );
}
