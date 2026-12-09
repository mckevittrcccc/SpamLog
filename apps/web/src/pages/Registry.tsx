import { useState } from "react";
import { api } from "../api";
import { dottedRaw, stamp } from "../format";
import { useLoad } from "../hooks";
import { ErrorNote, Loading } from "../parts";

const pad = (n: number) => String(n).padStart(2, "0");

/** "2026-11-18" + "18:13" in the browser's zone → ISO with offset. */
function localToIso(date: string, time: string): string {
  const d = new Date(`${date}T${time}`);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  return `${date}T${time}:00${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}

export function RegistryPage() {
  const list = useLoad(() => api.registrations(), "registrations");
  const now = new Date();
  const [phone, setPhone] = useState("");
  const [date, setDate] = useState(`${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
  const [time, setTime] = useState(`${pad(now.getHours())}:${pad(now.getMinutes())}`);
  const [notes, setNotes] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.addRegistration({ id: crypto.randomUUID(), phone_display: phone.trim(), registered_at: localToIso(date, time), notes });
      setPhone("");
      setNotes("");
      list.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm("Delete this registration? Calls are re-tagged against any remaining one.")) return;
    try {
      await api.deleteRegistration(id);
      list.reload();
    } catch (err) {
      setError(err);
    }
  };

  const items = list.data?.items ?? [];

  return (
    <section className="account-section">
      <h2>Do Not Call</h2>
      <p className="muted lede">
        Calls made before the earliest registration here took effect (31 days after registering) are marked{" "}
        <span className="before-dnc">⚠ Before DNC</span>.
      </p>

      {list.error ? <ErrorNote error={list.error} /> : null}
      {!list.data && !list.error ? <Loading /> : null}
      {list.data && items.length === 0 ? <p className="muted">No registration recorded yet. Add the one from your confirmation page.</p> : null}
      {items.length > 0 ? (
        <table className="plain registrations">
          <thead>
            <tr>
              <th>Number</th>
              <th>Registered</th>
              <th>Took effect</th>
              <th>Notes</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((r, i) => (
              <tr key={r.id} className={i === 0 ? undefined : "muted"}>
                <td className="mono">{dottedRaw(r.phone_display)}</td>
                <td className="mono nowrap">{stamp(r.registered_at)}</td>
                <td className="mono nowrap">{stamp(r.effective_at)}</td>
                <td>{r.notes}</td>
                <td>
                  <button type="button" className="link" onClick={() => remove(r.id)}>Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      <form className="registry-form" onSubmit={add}>
        <h3>Add a registration</h3>
        <div className="filters">
          <label>
            Number
            <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="214.555.0100" required />
          </label>
          <label>
            Date registered
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
          </label>
          <label>
            Time
            <input type="time" value={time} onChange={(e) => setTime(e.target.value)} required />
          </label>
        </div>
        <label className="wide">
          Notes
          <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Confirmation key, where the PDF is saved" />
        </label>
        <button type="submit" disabled={busy}>{busy ? "Adding…" : "Add registration"}</button>
        {error ? <ErrorNote error={error} /> : null}
      </form>
    </section>
  );
}
