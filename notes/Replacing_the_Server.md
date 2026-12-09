# Replacing the Server

What a new or rewritten server (another language, another database) must do so the phone app,
the web app and curl keep working unchanged. Part of this is in `openapi.json`. Part of it is
behavior the clients depend on that the spec states loosely or not at all; that part is listed
separately below, because it's what a rewrite would get wrong.

```mermaid
flowchart TB
  subgraph Spec["Written in openapi.json"]
    R[Paths, methods, bodies, status codes]
    E[problem+json errors]
    H[ETag / If-Match, Location, Retry-After]
    RO[Row shapes inside sync payloads]
  end
  subgraph Implied["Relied on, not fully written down"]
    SY[Sync push/pull semantics]
    DR[Derived values: attribution, registry state, findings]
    NU[Phone number matching by e164]
  end
  Spec --> Clients[Phone · Web · curl]
  Implied --> Clients
```

## 1. Match the spec

Start from `apps/server/openapi.json`. Every path, method, request body, response body and status
code in it is in use by at least one client. In particular:

- **Auth:** `Authorization: Bearer <token>` on everything except `/health` and
  `/pairings/claim`; 401 for missing, unknown or revoked tokens.
- **Errors:** `application/problem+json` with the exact `type` URNs
  (`urn:spamlog:problem:stale-revision`, …) and `detail`. The phone and web show `detail`, then
  `title`, to the person.
- **Creates** take the client's UUID: 201 new, 200 for an identical replay, 409 for the same ID
  with a different body. Clients retry creates on timeouts and count on this.
- **Revisions:** `ETag: "<n>"` on reads and writes of calls and companies; `If-Match` required on
  `PATCH`/`DELETE` (428 without, 412 when stale, `*` matches anything).
- **Paging:** `limit` and an opaque `cursor`, with `next_cursor: null` on the last page. The web
  app follows pages to the end.
- **Deletes** answer 204 with no body (the web app expects exactly that).
- **Files:** `PUT /blobs/{sha256}` answers 202 with `Location` and `Retry-After`, or 200 if the
  bytes are already held. `GET /blobs/{sha256}` answers 404 when there are no bytes yet; the phone
  reads that as "upload needed." The state names (`received`, `verified`, `preserved`,
  `backed_up`, `failed`) appear as-is in the clients.
- **Pairing:** `POST /pairings` returns `code`, `expires_at` and `server_urls` (the web app shows
  the addresses); `POST /pairings/claim` returns 201 with `{device_id, token}`; claiming with an
  existing device name revokes that device's old token.

## 2. Behavior the clients rely on beyond the spec

### Sync push (`POST /sync/push`)

- Apply ops **in the order sent**, each on its own. **Stop at the first op not applied** and say
  so with `stopped: true`; the phone resends from there.
- Remember every applied `op_id`; a resend must answer `duplicate`, not apply twice.
- For updates to calls and companies, compare `base_revision` and answer `conflict` with a
  `stale-revision` problem when it's behind. `null` overwrites.
- **Row shapes** are in the spec: one `…Row` schema per table (`CallRow`, `ObservationRow`, …),
  each listing the columns an update may change, with `if`/`then` rules tying each
  `record_type` and `op` to its row. A rewrite must accept exactly those shapes. They're
  generated from `SYNC_ROWS` in `packages/api`, the same table the sync code enforces, so they
  can't drift apart. A few cross-field rules (e.g. a call's `occurred_at` is set exactly when
  `occurred_precision` isn't `unknown`) can't be expressed in JSON Schema and live only in
  `packages/domain/src/records.ts`.
- **History deletes.** When the phone deletes an observation or assertion in the middle of a
  `supersedes_id` chain, it first sends an update that relinks the successor. The server must
  allow that relink (normally history can't change) and then the delete.
- **Phone numbers.** The phone makes its own ID for each number it sees. If the server already
  has that number (same `e164`), it must keep its existing record and treat the phone's ID as an
  alias of it from then on, in later ops too.

### Sync pull (`GET /sync/pull`)

- Changes come from one ordered log with an increasing `seq`. `cursor` is the last `seq` read;
  `more` is true while there may be more.
- **Leave out the requesting device's own changes.** The phone relies on not being sent back what
  it just pushed.
- On a first pull (`after=0`), list existing records **parents before children** (numbers, then
  calls, then the rows that refer to them), so each row can be inserted as it arrives.
- `upsert` carries the record as it is now, in its `…Row` shape (plus the server-maintained
  `updated_at` on calls and companies), or `null` if it was deleted since (a `delete` follows).
- A row with a `phone_number_id` or `subject_phone_number_id` also carries that number as
  `phone_number_e164` / `subject_phone_number_e164`; the phone matches numbers by value.
- Extra columns are fine (the phone ignores columns it doesn't have). Renamed or missing ones are
  not.

```mermaid
sequenceDiagram
  participant P as Phone
  participant S as Server
  P->>S: push ops 1..n
  Note over S: apply in order, record op_id,<br/>tag the changes with this device
  S-->>P: applied/duplicate ..., stopped?
  P->>S: pull after=cursor
  Note over S: log rows after cursor,<br/>minus this device's own
  S-->>P: changes, cursor, more
```

### Computed values

The web app and the phone display these without computing them, so a new server has to produce
the same results. The rules are plain TypeScript in `packages/domain`, which a server in another
language would have to port:

| Value | Rule lives in |
| --- | --- |
| A call's `attribution` (verified / tentative / conflicting / none) | `attribution.ts`, `assertions.ts` |
| A call's `registry_state` (Do Not Call, 31-day waiting period) | `registry.ts` |
| A company's `counts` | `attribution.ts` |
| `/findings` (repeat contact, calls after a stop request, …) | `patterns.ts` |
| A file's `preservation` | `preservation.ts` |
| Allowed state changes (outbox, blobs, uploads) | `machines.ts` |

### Small things that still break clients

- **The web app goes through the Vite proxy in development** and reads 502/504 as "server not
  running." A rewrite should listen on the same port (3000) or `SPAMLOG_API` must point Vite at
  it.
- **`/dev/mock-data`** (`POST` and `DELETE`) is used by the web app's Account page.
- **`Retry-After`** on `GET /blobs/{sha256}` while work remains; the phone waits that long
  between polls.
- **Timestamps** are ISO 8601 strings; IDs are UUIDs.
- **`/health`** with no token, for anything checking the server is up.

## 3. Checking a rewrite

Today's tests run inside this server's process: `apps/server/test` drives the API in memory and
checks every response against `openapi.json` (`test/contract.ts`), and `apps/mobile/test` runs
the phone's sync code against it. Neither can point at a different server yet. To reuse them on
a rewrite, the test client would need to send real HTTP to a URL instead of calling the app
in memory; the checks themselves would carry over unchanged.

Until then, by hand:

1. `pnpm seed --reset` on the old server and dump a few responses (`curl … | jq`) as references.
2. Run the rewrite on :3000, run the steps in `How_to_Test_It.md`, and compare.
3. Pair the phone, add mock data, Sync now: push, upload and pull must all go through with
   no failures.
