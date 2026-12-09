# Writing a Client

What a new frontend (another app, a CLI, a script) needs to know to work against the SpamLog API
as it is, with no server changes. Everything here is in the spec; this page is the order to read
it in.

```mermaid
flowchart LR
  subgraph Clients
    W[Web app]
    P[Phone app]
    C[curl]
    N[Your client]
  end
  W -- /api via Vite proxy --> S
  P -- LAN, direct --> S
  C -- direct --> S
  N -- direct --> S
  S[API server :3000] --> DB[(Postgres)]
  S --> F[(Stored files)]
```

## 1. Find the contract

| What | Where |
| --- | --- |
| Interactive docs | `http://localhost:3000/docs` |
| Machine-readable spec (OpenAPI 3.1) | `GET /openapi.json`, also committed as `apps/server/openapi.json` |
| Alive check, no token | `GET /health` → `{"status":"ok","version":…}` |

Generate types from the spec rather than writing them by hand (any OpenAPI generator, e.g.
`npx openapi-typescript apps/server/openapi.json -o api.d.ts`). A TypeScript client inside this
repo can import the zod schemas from `@spamlog/api` directly, as the web app does.

## 2. Get a token

Every request except `/health` and `/pairings/claim` needs `Authorization: Bearer <token>`.

- **On this machine:** use `SPAMLOG_TOKEN` from `.env` (`source .env`), or make a separate one
  with the server stopped: `pnpm run token create <name>`.
- **On another device:** pair it. An already signed-in client calls `POST /pairings`, gets an
  8-character code (single use, 10 minutes) and the server's LAN addresses; the new device sends
  `POST /pairings/claim {code, device_name}` and receives its own token. Claiming with a name
  already in use revokes that name's old token.

```mermaid
sequenceDiagram
  participant A as Signed-in client
  participant S as Server
  participant N as New device
  A->>S: POST /pairings
  S-->>A: code, expires_at, server_urls
  A-->>N: (person reads the code over)
  N->>S: POST /pairings/claim {code, device_name}
  S-->>N: 201 {device_id, token}
```

A 401 means the token is missing, unknown or revoked. There is no refresh; get a new token.

## 3. Conventions every call follows

**JSON.** Request bodies are `application/json`. Timestamps are ISO 8601 strings in UTC.

**Errors** are `application/problem+json`. Branch on `type`, not on the message:

| `type` | Status | Meaning for the client |
| --- | --- | --- |
| `urn:spamlog:problem:invalid-request` | 400 | Fix the request; `issues[].path` says where |
| `urn:spamlog:problem:unauthenticated` | 401 | Get a token |
| `urn:spamlog:problem:not-found` | 404 | Gone or never existed |
| `urn:spamlog:problem:id-conflict` | 409 | That ID belongs to a different record |
| `urn:spamlog:problem:stale-revision` | 412 | Someone changed it; re-read, then retry |
| `urn:spamlog:problem:payload-too-large` | 413 | File too big |
| `urn:spamlog:problem:invalid-state` | 422 | Valid request, but it would break a rule |
| `urn:spamlog:problem:precondition-required` | 428 | Send `If-Match` |

**You choose the IDs.** Creates take a client-generated UUID (UUIDv7 recommended). That makes a
retried create safe:

| Sent | Answer |
| --- | --- |
| New ID | 201 with the record and `Location` |
| Same ID, same body again | 200 with the record (a replay, nothing new) |
| Same ID, different body | 409 |

So on a timeout, send the exact same request again.

**Lists are paged.** `?limit=` (1 to 200, default 50) and `?cursor=` from the previous page's
`next_cursor`. `null` means the last page. Treat cursors as opaque.

**Edits need the revision.** Reads of a call or company return `ETag: "3"`. Send it back as
`If-Match: "3"` on `PATCH` or `DELETE`. A changed record answers 412; no `If-Match` answers 428;
`If-Match: *` means "whatever revision it's at now."

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: GET /calls/{id}
  S-->>C: 200, ETag: "3"
  C->>S: PATCH /calls/{id}, If-Match: "3"
  alt nobody else changed it
    S-->>C: 200, ETag: "4"
  else changed since
    S-->>C: 412 stale-revision
    C->>S: GET /calls/{id} (re-read, decide, retry)
  end
```

## 4. The resources

| Resource | Paths |
| --- | --- |
| Calls | `/calls`, `/calls/{id}` (list, create, read, edit, delete) |
| A call's history | `/calls/{id}/observations`, `/calls/{id}/assertions` (append only) |
| A call's files | `/calls/{id}/evidence` (records), `/blobs/{sha256}` (bytes) |
| Companies | `/entities`, `/entities/{id}` |
| Patterns | `/findings` (read only, computed) |
| Do Not Call | `/dnc-registrations` |
| Devices | `/pairings`, `/pairings/claim` |
| Offline sync | `/sync/push`, `/sync/pull` |
| Development | `/dev/mock-data` |

Several fields are computed by the server and read only: a call's `attribution` and
`registry_state`, a company's `counts`, and everything under `/findings`. Display them; don't
recompute them.

History is append only. To "edit" an observation or assertion, create a new one with
`supersedes_id` pointing at the old one.

## 5. Files take two steps

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: POST /calls/{id}/evidence {id, sha256, size_bytes, ...}
  S-->>C: 201, preservation: awaiting_upload
  C->>S: PUT /blobs/{sha256} (the bytes)
  S-->>C: 202, Location: /blobs/{sha256}, Retry-After: 1
  loop until backed_up or failed
    C->>S: GET /blobs/{sha256}
    S-->>C: state (+ Retry-After while working)
  end
  C->>S: GET /blobs/{sha256}/content
  S-->>C: the bytes, ETag = hash
```

Compute the SHA-256 yourself first; it's the file's name. A `PUT` of bytes the server already
has answers 200 without reading them. After `failed`, upload again.

## 6. Pick an online or offline client

**Online, like the web app.** Call the REST resources directly. Nothing to store; the server is
the only copy. To notice changes made elsewhere, re-read (the web app re-lists calls every 10
seconds while visible and compares).

**Offline, like the phone.** Keep your own database and sync it:

1. Write locally, and queue each change as an op: `{op_id, op, record_type, record_id,
   base_revision, payload}`. The payload is a row in the shape of that table's `…Row` schema in
   the spec (`CallRow`, `ObservationRow`, …); for an update, only the columns its description
   lists.
2. `POST /sync/push` with ops in the order they happened. Each result is `applied`,
   `duplicate` (already applied; resending is safe), `conflict` (revision moved) or `rejected`.
   The server stops at the first op it can't apply (`stopped: true`); fix or drop it before the
   rest can go.
3. `GET /sync/pull?after=<cursor>` until `more` is false, saving `cursor` each time. You don't
   get back your own changes. Apply `upsert` rows, delete on `delete`. A row whose phone number
   your database knows by a different ID carries the number itself as `<column>_e164`, so match
   on that.

```mermaid
sequenceDiagram
  participant D as Your device
  participant S as Server
  D->>S: POST /sync/push {ops}
  S-->>D: results[], stopped
  loop while more
    D->>S: GET /sync/pull?after=cursor
    S-->>D: changes[], cursor, more
  end
```

Push before pull, and don't overwrite a record you still have unsent changes to (the phone keeps
yours and picks up the server's version after its own goes through).

## 7. Checklist

- [ ] Token sent on every request; 401 handled by asking for a new one
- [ ] Errors read from `type`, with `detail` shown to the person
- [ ] IDs made on the client; timeouts retried with the identical request
- [ ] `ETag` kept from reads and sent as `If-Match`; 412 handled by re-reading
- [ ] Pages followed until `next_cursor` is null
- [ ] Computed fields displayed, not recomputed
- [ ] Files: record, then bytes, then poll
