# How SpamLog Works

## The pieces

```mermaid
flowchart LR
  subgraph Phone["Android app (Expo)"]
    UI[Screens] --> Repo[Data layer]
    Repo --> SQLite[(SQLite)]
    Repo --> Outbox[(Outbox)]
    Repo --> Files[[Recording files]]
  end

  subgraph Laptop
    Server["API server (Fastify)"] --> PG[(PGlite / Postgres)]
    Web["Web app (Vite + React)"] -->|/api proxy| Server
    CLI["pnpm seed / pnpm run token"] --> PG
  end

  Outbox -->|POST /sync/push| Server
  Files -->|PUT /blobs/sha256| Server
  Server -->|GET /sync/pull| Repo
  Server --> Store[[Stored files + backup]]
  Phone -->|POST /pairings/claim| Server
  Browser((Browser)) --> Web
  Browser -->|/docs| Server
```

- **Phone**: where calls get reported. Everything is written to local SQLite first, so the app
  works offline. Every change is also queued in an outbox for the server.
- **Server**: the shared record. It validates every change against the same rules the phone
  uses, stores it in Postgres (PGlite in development), and serves the HTTP API and its docs.
- **Web app**: read-mostly view of everything on the server: calls, companies, patterns,
  Do Not Call registrations, and phone pairing.

## Packages

```mermaid
flowchart TD
  domain["packages/domain<br/>enums · record schemas · state machines<br/>attribution · patterns · registry"]
  api["packages/api<br/>HTTP request/response schemas<br/>problem types"]
  synth["packages/synth<br/>seeded synthetic dataset"]
  server["apps/server"]
  web["apps/web"]
  mobile["apps/mobile"]

  domain --> api
  domain --> synth
  domain --> server
  domain --> mobile
  api --> server
  api --> web
  synth --> server
  synth --> mobile
```

The rules live once, in `packages/domain`, and every app uses them. The server's Postgres
triggers and the phone's SQLite triggers are generated from the same state machine tables.

```mermaid
flowchart LR
  M["machines.ts<br/>(transition tables)"] -->|pnpm gen:sql| T["0003_generated_triggers.sql<br/>Postgres triggers"]
  M -->|"sqliteMachineTriggers()"| S["Phone schema v3<br/>SQLite triggers"]
  M -->|canTransition| TS[TypeScript checks]
  E["enums.ts"] -->|pnpm gen:sql| ET["0001_generated_types.sql<br/>Postgres enum types"]
```

## Data model

```mermaid
erDiagram
  calls ||--o{ call_numbers : "shows"
  phone_numbers ||--o{ call_numbers : "is"
  calls ||--o{ observations : "documented on"
  calls ||--o{ assertions : "subject of"
  entities ||--o{ assertions : "object of"
  entities ||--o{ entity_aliases : "also called"
  entities |o--o{ entities : "merged into"
  assertions ||--o{ assertion_support : "backed by"
  observations |o--o{ assertion_support : ""
  evidence ||--o{ evidence_links : "attached to"
  calls ||--o{ evidence_links : ""
  evidence ||--o{ custody_events : "history"
  blobs |o--o{ evidence : "same sha256"
  observations |o--o| observations : "supersedes"
  assertions |o--o| assertions : "supersedes"

  calls {
    uuid id
    timestamptz occurred_at
    enum occurred_precision
    enum answered
    enum intake_status
    int revision
  }
  entities {
    uuid id
    text display_name
    bool provisional
    uuid merged_into_id
  }
  observations {
    uuid id
    enum kind
    text value
    uuid supersedes_id
    bool is_retraction
  }
  assertions {
    uuid id
    enum relation
    enum basis
    enum status
    uuid supersedes_id
  }
  evidence {
    uuid id
    char sha256
    bigint size_bytes
  }
```

Plus, outside the record itself: `dnc_registrations`, `devices` (hashed tokens),
`pairing_codes`, `sync_ops` (which phone ops were applied) and `create_receipts`
(the body hash behind each create, for idempotent retries).

### Two kinds of record

| Kind | Tables | Can change? |
|---|---|---|
| Current state | `calls`, `entities` | Yes, with a `revision` that goes up on every change |
| History | `observations`, `assertions`, `evidence`, `custody_events` | Never. Corrections are new rows |

History is append-only. A correction is a new row that points at the row it replaces, so the
original is always still there to show what was believed and when.

```mermaid
flowchart LR
  A1["Observation<br/>claimed_company_name = 'Lorem Group'"]
  A2["Observation<br/>claimed_company_name = 'Lorem Group LLC'<br/>supersedes A1"]
  A3["Retraction<br/>supersedes A2"]
  A1 --> A2 --> A3
```

Each row can be superseded at most once (chains, never forks). A successor must be about
the same call and kind (observations) or the same subject (assertions).

## Who called? Attribution

Attribution is **computed, never stored**. Each read looks at a call's live assertions (not
superseded, not rejected), resolves merged companies to the survivor, and decides:

```mermaid
flowchart TD
  start([Call]) --> live{Live responsibility<br/>assertions?}
  live -->|none| U[unattributed]
  live -->|some| n{How many<br/>companies?}
  n -->|more than one| C[conflicting]
  n -->|one| v{Any verified<br/>by the user?}
  v -->|yes| V[verified]
  v -->|no| T["tentative<br/>(e.g. only the caller's claim)"]
```

A caller's claim can never count as verified. Only the user's own verification can.

## Patterns

The repeat contact rule groups calls by their attributed company and reports any company at
or above the threshold (default 3 calls). Each finding lists plain facts: the number of calls,
calls after a documented request not to call again, and calls after the Do Not Call
registration took effect. It states facts only, never legal conclusions.

## Do Not Call registration

`registry_state` is computed on every read from the call's time and the **earliest** recorded
registration. The FTC gives telemarketers 31 days to update their lists, so a call inside that
window is tagged separately.

```mermaid
flowchart LR
  B["before_registration"]:::t --> R[["Registered"]]
  R --> W["waiting_period<br/>31 days"]:::t --> E[["Takes effect"]]
  E --> A["after_effective"]:::t
  classDef t fill:#eef,stroke:#88a
```

| `registry_state` | When |
|---|---|
| `no_registration` | No registration recorded |
| `time_unknown` | The call's time isn't known |
| `before_registration` | Before the registration date |
| `waiting_period` | Within the 31 days after |
| `after_effective` | After it took effect |

## Phone: reporting a call

The intake is a guided wizard. Every step saves immediately to a draft, so closing the app
loses nothing.

```mermaid
flowchart LR
  when[When?] --> number[Number shown] --> answered{Answered?}
  answered -->|missed| company
  answered -->|answered / voicemail / not sure| claimed[Who they said they were]
  claimed --> details[What happened] --> recording[Recording?] --> company[Company]
  company --> done([Done → complete])
```

A missed call skips the questions that need a conversation.

## Phone: outbox and sync

Every local change (insert, update, delete) is queued in the outbox in order.

```mermaid
stateDiagram-v2
  [*] --> pending: change saved
  pending --> sent: server applied it
  pending --> failed: server refused it
  failed --> pending: Retry
  failed --> [*]: Discard
  sent --> [*]
```

These transitions are enforced by SQLite triggers generated from `outboxMachine`.

```mermaid
sequenceDiagram
  participant P as Phone
  participant S as Server
  participant DB as Postgres

  P->>S: POST /sync/push (up to 200 ops, oldest first)
  loop each op, in order
    S->>DB: apply in a transaction
    alt applied, or already applied before
      S-->>P: applied / duplicate
    else revision moved on
      S-->>P: conflict + current row
    else breaks a rule
      S-->>P: rejected + reason
    end
  end
  Note over S: stops at the first op not applied,<br/>so later ops never jump the queue
  P->>P: mark applied ops sent, the refused one failed
```

The server remembers each applied op's ID, so resending a batch after a dropped connection
is safe.

After pushing, the phone pulls. Database triggers log every change to a synced record (and to
Do Not Call registrations) with the device whose push caused it, so a pull leaves out the phone's
own changes.

```mermaid
sequenceDiagram
  participant P as Phone
  participant S as Server

  P->>S: GET /sync/pull?after=cursor
  S-->>P: changes since then: upsert (current row) or delete
  loop each change, in order
    alt the phone has an unsent change to that record
      P->>P: keep the phone's version, offer it again next time
    else
      P->>P: write it directly (never queued back)
    end
  end
  P->>P: save the cursor (held at the first kept change)
```

A number the phone and server each recorded separately is matched by the number itself, so it
isn't stored twice.

## Phone: pairing

```mermaid
sequenceDiagram
  participant W as Web app (signed in)
  participant S as Server
  participant P as Phone

  W->>S: POST /pairings
  S-->>W: code XXXX-XXXX (works once, for 10 minutes)
  Note over W,P: you type the code into the phone
  P->>S: POST /pairings/claim {code, device name}
  S->>S: revoke any old token with that device name
  S-->>P: new token (stored only as a hash on the server)
  P->>S: later requests: Authorization: Bearer token
```

## Recordings

A file's record (name, size, SHA-256) syncs like any other record. Its bytes go separately,
named by their hash. The upload only writes them to disk; everything slow happens afterwards,
so the client is answered at once and polls.

```mermaid
sequenceDiagram
  participant C as Phone or curl
  participant S as Server
  participant W as Worker (in the server)
  C->>S: POST /calls/{id}/evidence (or sync push)
  C->>S: PUT /blobs/{sha256} + bytes
  S->>S: write to incoming/, blobs.state = received
  S-->>C: 202, Location: /blobs/{sha256}, Retry-After: 1
  S->>W: kick
  W->>W: re-hash → verified
  W->>W: copy to primary/, sync, read back → preserved
  W->>W: copy to backup/, sync, read back → backed_up
  C->>S: GET /blobs/{sha256}
  S-->>C: state + custody events
```

Each step is its own transaction and adds a custody event. A blob left mid-way by a restart
is picked up again when the server starts. Uploading the same bytes again is answered 200
without reading them. A blob whose bytes don't hash to its name goes to `failed`; uploading
again starts it over.

```mermaid
stateDiagram-v2
  direction LR
  state "Phone (local_state)" as phone {
    imported_local --> awaiting_upload: record sent
    awaiting_upload --> uploading
    awaiting_upload --> uploaded: server already has it
    uploading --> uploaded: 202 or 200
    uploading --> awaiting_upload: upload failed, try next sync
    uploaded --> awaiting_upload: server failed the bytes
    imported_local --> failed
    awaiting_upload --> failed
    uploading --> failed
    failed --> awaiting_upload
  }
```

```mermaid
stateDiagram-v2
  direction LR
  state "Server (blobs.state)" as server {
    received --> verified: re-hash matches
    verified --> preserved: stored and read back
    preserved --> backed_up: backup copy read back
    received --> failed
    verified --> failed
    preserved --> failed
    backed_up --> failed
    failed --> received: upload again
  }
```

The phone keeps the server's state in `local_server_state`, polled after each sync, and shows
whichever of the two says more. Files deleted on every call that had them are swept: their
blob, custody events, stored copy and backup are removed.

## Deleting

History rows are immutable, so deleting is a deliberate, separate path. On the phone, a
delete runs inside a transaction that briefly lifts the immutability triggers, removes the
record and everything attached to it, and queues a delete for the server only if the record
had already been sent.

```mermaid
flowchart TD
  D[Delete report] --> Q{Was its insert<br/>already sent?}
  Q -->|no| L[Drop its pending ops<br/>delete locally]
  Q -->|yes| S[Delete locally<br/>queue a delete op]
  S --> P[Server applies the delete<br/>on next sync]
```

Over the HTTP API, `DELETE /calls/{id}` and `DELETE /entities/{id}` do the same cleanup on
the server in one transaction. History that corrected a deleted row is relinked to the row
before it, so a correction chain gets shorter but never breaks.

Arrows point from a link to the one that corrected it:

```mermaid
flowchart LR
  A0["1 · Company C"] --> A1["2 · Company A<br/>(deleted)"] -.-> A2["3 · Company B"]
  A0 ==>|after the delete| A2
```

Developer buttons: **Mock data** adds 50 synthetic reports (with short beep recordings) through
the same path as real ones, so they sync too. **Flush data → Mock only** deletes just those (and
queues their server deletes). **Flush data → Delete all** clears the phone only.

The web app has the same pair under Account → Developer, working on the server: **Mock data**
adds 50 synthetic calls, and **Flush mock data** deletes everything made by it or by
`pnpm seed`, which the server lists in `mock_records`.

## HTTP API conventions

```mermaid
flowchart TD
  R[Request] --> A{Bearer token valid?}
  A -->|no| E401[401 unauthenticated]
  A -->|yes| V{Valid request?}
  V -->|no| E400[400 invalid-request]
  V -->|yes| H[Handler]
  H --> F{Found?}
  F -->|no| E404[404 not-found]
  F -->|yes| M{Change?}
  M -->|read| OK[200 + ETag]
  M -->|create| C{Same ID exists?}
  C -->|no| C201[201 + Location + ETag]
  C -->|same body| C200[200, existing record]
  C -->|different body| E409[409 id-conflict]
  M -->|update| I{If-Match sent?}
  I -->|no| E428[428 precondition-required]
  I -->|stale| E412[412 stale-revision + current]
  I -->|current| X{Result breaks a rule?}
  X -->|yes| E422[422 invalid-state]
  X -->|no| U200[200 + new ETag]
```

- Errors are `application/problem+json` with `type` `urn:spamlog:problem:<kind>`.
- Clients choose IDs (UUIDv7), so a create can be retried safely.
- Lists page with an opaque `next_cursor`.
- The OpenAPI 3.1 spec is generated from the route schemas, served at `/openapi.json`, and
  rendered at `/docs`.
