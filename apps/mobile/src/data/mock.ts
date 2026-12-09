import { Directory, File, Paths } from "expo-file-system";
import { generateScenario } from "@spamlog/synth";
import { insert, insertLocal, tx } from "./repo";

// Mock data is the synthetic 50-call scenario from packages/synth, dated over
// the past week. Text is generated lorem ipsum. Recordings are short beeps.
// Mock rows are queued for sync like real ones; mock_records lists the calls
// and entities so "Flush → Mock only" can find them (and sync the deletes).

const NOTES = [523.25, 587.33, 659.25, 783.99, 880, 1046.5];

/** 8 kHz 8-bit mono WAV: `count` beeps of 120 ms, about 1.6 KB per beep. */
function beepWav(freq: number, count: number): Uint8Array {
  const rate = 8000;
  const onLen = Math.round(0.12 * rate);
  const period = Math.round(0.2 * rate);
  const fade = Math.round(0.005 * rate);
  const n = count * period;
  const out = new Uint8Array(44 + n);
  const v = new DataView(out.buffer);
  const tag = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) out[offset + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  v.setUint32(4, 36 + n, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate, true); // byte rate
  v.setUint16(32, 1, true); // block align
  v.setUint16(34, 8, true); // bits per sample
  tag(36, "data");
  v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) {
    const p = i % period;
    let sample = 128;
    if (p < onLen) {
      const env = Math.min(1, p / fade, (onLen - p) / fade);
      sample = 128 + Math.round(70 * env * Math.sin((2 * Math.PI * freq * i) / rate));
    }
    out[44 + i] = sample;
  }
  return out;
}

export async function addMockData(): Promise<void> {
  const midnight = new Date();
  midnight.setHours(0, 0, 0, 0);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
  const { dataset: d } = generateScenario({
    seed: Date.now() % 2_147_483_647,
    weekStartUtcMs: midnight.getTime() - 7 * 86_400_000,
    tz,
  });

  // One beep file per distinct synthetic file, so the dedup case stays a dedup.
  const beeps = new Map<string, { uri: string; sha256: string; size: number; name: string }>();
  const written: File[] = [];
  try {
    for (const [i, synthSha] of [...new Set(d.evidence.map((e) => e.sha256))].entries()) {
      const owner = d.evidence.find((e) => e.sha256 === synthSha)!;
      const dir = new Directory(Paths.document, "evidence", owner.id);
      dir.create({ intermediates: true });
      const name = `beep-${i + 1}.wav`;
      const file = new File(dir, name);
      await file.write(beepWav(NOTES[i % NOTES.length]!, (i % 3) + 1));
      written.push(file);
      beeps.set(synthSha, { uri: file.uri, sha256: await file.digest("SHA-256"), size: file.size, name });
    }

    await tx(async (t) => {
      const numberId = new Map<string, string>();
      for (const pn of d.phone_numbers) {
        const existing = await t.getFirstAsync<{ id: string }>("SELECT id FROM phone_numbers WHERE e164 = ?", pn.e164);
        if (existing) numberId.set(pn.id, existing.id);
        else {
          await insert(t, "phone_numbers", pn);
          numberId.set(pn.id, pn.id);
        }
      }
      const mapNumber = (id: string | null) => (id === null ? null : (numberId.get(id) ?? id));

      for (const c of d.calls) {
        await insert(t, "calls", c, { local_intake_step: 0 });
        await insertLocal(t, "mock_records", { record_type: "calls", record_id: c.id });
      }
      for (const n of d.call_numbers) await insert(t, "call_numbers", { ...n, phone_number_id: mapNumber(n.phone_number_id) });
      for (const e of d.entities) {
        await insert(t, "entities", e);
        await insertLocal(t, "mock_records", { record_type: "entities", record_id: e.id });
      }
      for (const a of d.entity_aliases) await insert(t, "entity_aliases", a);
      for (const e of d.evidence) {
        const beep = beeps.get(e.sha256)!;
        await insert(
          t,
          "evidence",
          { ...e, sha256: beep.sha256, size_bytes: beep.size, original_filename: beep.name, mime_type: "audio/wav", source_metadata: { mock: true } },
          { local_path: beep.uri, local_state: "imported_local" },
        );
      }
      for (const l of d.evidence_links) await insert(t, "evidence_links", l);
      for (const c of d.custody_events) {
        if (c.kind === "imported" && c.evidence_id) await insert(t, "custody_events", { ...c, blob_sha256: null });
      }
      for (const o of d.observations) await insert(t, "observations", o);
      for (const a of d.assertions) {
        await insert(t, "assertions", { ...a, subject_phone_number_id: mapNumber(a.subject_phone_number_id) });
      }
      for (const s of d.assertion_support) await insert(t, "assertion_support", s);
    });
  } catch (e) {
    for (const f of written) {
      try {
        const dir = f.parentDirectory;
        if (f.exists) f.delete();
        if (dir.exists && dir.list().length === 0) dir.delete();
      } catch {
        // best effort
      }
    }
    throw e;
  }
}
