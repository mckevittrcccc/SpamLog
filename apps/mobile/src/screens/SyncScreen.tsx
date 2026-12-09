import { useCallback, useEffect, useState } from "react";
import { Alert, View } from "react-native";
import {
  discardFailed,
  loadSyncSettings,
  outboxSummary,
  pair,
  retryFailed,
  saveServerUrl,
  suggestedServerUrl,
  syncNow,
  unpair,
  type OutboxSummary,
  type SyncRun,
  type SyncSettings,
} from "../data/sync";
import { useData, useNav } from "../nav";
import { Badge, Button, Card, Field, KeyValue, Loading, Row, Screen, Section, T } from "../ui/components";
import { formatTimestamp } from "../ui/format";
import { font, space, useTheme } from "../ui/theme";

export function SyncScreen() {
  const nav = useNav();
  const { refresh } = useData();
  const [settings, setSettings] = useState<SyncSettings | null>(null);
  const [summary, setSummary] = useState<OutboxSummary | null>(null);
  const [url, setUrl] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"save" | "pair" | "sync" | null>(null);
  const [lastRun, setLastRun] = useState<SyncRun | null>(null);
  const theme = useTheme();

  const reload = useCallback(async () => {
    const [s, o] = await Promise.all([loadSyncSettings(), outboxSummary()]);
    setSettings(s);
    setSummary(o);
    return s;
  }, []);

  useEffect(() => {
    void reload().then((s) => setUrl(s.serverUrl ?? suggestedServerUrl() ?? ""));
  }, [reload]);

  const run = async (which: "save" | "pair" | "sync", fn: () => Promise<unknown>, title: string) => {
    setBusy(which);
    try {
      await fn();
    } catch (e) {
      Alert.alert(title, (e as Error).message);
    } finally {
      await reload();
      await refresh();
      setBusy(null);
    }
  };

  if (!settings || !summary) return <Loading />;
  const paired = settings.token !== null;
  const urlChanged = url.trim().replace(/\/+$/, "") !== (settings.serverUrl ?? "");

  return (
    <Screen title="Sync" onBack={nav.back}>
      <Section title="Server">
        <Field value={url} onChangeText={setUrl} placeholder="http://192.168.1.20:3000" autoCapitalize="none" autoCorrect={false} keyboardType="url" />
        {urlChanged ? <Button label={busy === "save" ? "Saving…" : "Save address"} onPress={() => run("save", () => saveServerUrl(url), "Not saved")} disabled={busy !== null} /> : null}
      </Section>

      {settings.serverUrl ? (
        paired ? (
          <Section title="This phone">
            <Row>
              <Badge label="Paired" tone="good" />
              <Button kind="ghost" label="Unpair" onPress={() => run("pair", unpair, "Not unpaired")} style={{ minHeight: 32 }} />
            </Row>
          </Section>
        ) : (
          <Section title="Pair this phone">
            <T muted size={font.small}>In the web app, open Account → Pair a phone, then enter the address and code it shows.</T>
            <Field value={code} onChangeText={setCode} placeholder="XXXX-XXXX" autoCapitalize="characters" autoCorrect={false} />
            <Button kind="primary" label={busy === "pair" ? "Pairing…" : "Pair"} onPress={() => run("pair", () => pair(code), "Not paired")} disabled={busy !== null || code.trim().length < 8} />
          </Section>
        )
      ) : null}

      <Section title="Queue">
        <Card>
          <KeyValue label="Waiting" value={String(summary.pending)} />
          <KeyValue label="Sent" value={String(summary.sent)} />
          <KeyValue label="Failed" value={String(summary.failed.length)} />
          <KeyValue label="Last sync" value={settings.lastSyncAt ? formatTimestamp(settings.lastSyncAt) : "Never"} />
          {lastRun ? <KeyValue label="Received" value={String(lastRun.pulled)} /> : null}
          {lastRun && lastRun.kept > 0 ? <KeyValue label="Kept yours" value={String(lastRun.kept)} /> : null}
          {lastRun ? <KeyValue label="Files sent" value={String(lastRun.uploaded)} /> : null}
          {lastRun?.uploadErrors.map((e) => (
            <T key={e} size={font.small} color={theme.danger}>
              {e}
            </T>
          ))}
        </Card>
        <Button
          kind="primary"
          big
          label={busy === "sync" ? "Syncing…" : "Sync now"}
          onPress={() => run("sync", async () => setLastRun(await syncNow()), "Sync stopped")}
          disabled={busy !== null || !paired}
        />
      </Section>

      {summary.failed.length > 0 ? (
        <Section title="Failed">
          {summary.failed.map((f) => (
            <Card key={f.seq}>
              <T bold>{`${f.op} ${f.record_type}`}</T>
              {f.error ? <T muted size={font.small}>{f.error}</T> : null}
              <View style={{ flexDirection: "row", gap: space.sm, marginTop: space.xs }}>
                <Button label="Retry" onPress={() => run("sync", () => retryFailed(f.seq), "Not retried")} style={{ flex: 1, minHeight: 36 }} />
                <Button
                  kind="danger"
                  label="Discard"
                  onPress={() =>
                    Alert.alert("Discard this change?", "The server will never receive it. It stays on this phone.", [
                      { text: "Cancel", style: "cancel" },
                      { text: "Discard", style: "destructive", onPress: () => run("sync", () => discardFailed(f.seq), "Not discarded") },
                    ])
                  }
                  style={{ flex: 1, minHeight: 36 }}
                />
              </View>
            </Card>
          ))}
        </Section>
      ) : null}
    </Screen>
  );
}
