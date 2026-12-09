# How to Test SpamLog

Three levels: the automated suite, the API by hand, and the whole system end to end with the phone.

```mermaid
flowchart LR
  A["1 · Automated<br/>pnpm test"] --> B["2 · API by hand<br/>curl + /docs"] --> C["3 · End to end<br/>phone → server → web"]
```

## 1. Automated

From the repo root:

```sh
npx pnpm install
npx pnpm typecheck
npx pnpm test
```

No database or phone is needed. Server tests run Postgres in-process (PGlite, in memory), and
phone tests run the real data layer on Node's built-in SQLite with the Expo modules stubbed.

```mermaid
flowchart TD
  subgraph domain["packages/domain"]
    d1[state machines] ~~~ d2[attribution] ~~~ d3[patterns] ~~~ d4[Do Not Call registry]
  end
  subgraph synth["packages/synth"]
    s1[50-call scenario matches the brief] ~~~ s2[deterministic per seed]
  end
  subgraph server["apps/server"]
    v1[schema + triggers] ~~~ v2[every route] ~~~ v3[OpenAPI contract]
  end
  subgraph mobile["apps/mobile"]
    m1[local data layer] ~~~ m2[sync against a real server]
  end
  domain --> server
  domain --> mobile
  synth --> server
  synth --> mobile
```

| Suite | File | What it proves |
|---|---|---|
| Domain | `packages/domain/test/domain.test.ts` | Phone number normalization; state machines can't skip steps; a caller's claim is never "verified"; attribution states; the 31-day registry rule |
| Patterns | `packages/domain/test/patterns.test.ts` | Repeat contact fires at the threshold, counts calls after a do-not-call request, ignores retractions, uses no legal wording |
| Synthetic data | `packages/synth/test/synth.test.ts` | The scenario is deterministic, every row passes its schema, and it covers the missing-data and failure states |
| Database | `apps/server/test/schema.test.ts` | Generated SQL is current; history rows are immutable; triggers enforce the machines, merges, chains, revocation and pairing |
| API | `apps/server/test/api.test.ts` | Auth, paging, filters, idempotent creates, ETag/If-Match, problem responses, history, findings, sync, pairing, Do Not Call |
| Phone | `apps/mobile/test/data.test.ts` | Deletes and flushes, mock data, outbox rules, and real two-way sync with a server over HTTP |

### How the API tests check the contract

```mermaid
flowchart LR
  R[Route schemas] -->|pnpm gen:openapi| J[openapi.json<br/>committed]
  J --> T1{"Committed file<br/>still current?"}
  Req[Each test request] --> Res[Response]
  Res --> T2{"Valid against openapi.json?<br/>(Ajv, independent of the server)"}
  Res --> Log[(Exercised statuses)]
  Log --> T3{"Every documented status<br/>of every operation produced?"}
```

The last test fails if any documented response (for example a 412 on `PATCH /entities/{id}`)
is never exercised by a test.

### When something fails

| Message | Fix |
|---|---|
| `committed migrations match the domain package` | `npx pnpm gen:sql` |
| `openapi.json is current` | `npx pnpm gen:openapi` |
| Anything else | A real regression: read the assertion |

Run one file or one test:

```sh
npx vitest run apps/server/test/api.test.ts
npx vitest run -t "stale"
```

## 2. The API by hand

Start a fresh server with synthetic data:

```sh
npx pnpm seed --reset
npx pnpm dev:server        # adds SPAMLOG_TOKEN to .env the first time
```

Keep the server running and use a second terminal:

```sh
source .env                # from the repo root
export T=$SPAMLOG_TOKEN
export B=http://localhost:3000
open $B/docs               # interactive docs; Authorize with the token
```

Each block below shows what you should see. The web app's **Curl Wizard** tab builds commands like
these step by step, with random or lorem values where you want them, ready to paste.

```mermaid
sequenceDiagram
  participant You
  participant API
  You->>API: GET /health
  API-->>You: 200 {"status":"ok"}
  You->>API: GET /calls (no token)
  API-->>You: 401 problem+json, WWW-Authenticate: Bearer
  You->>API: POST /calls {id}
  API-->>You: 201 Location, ETag "1"
  You->>API: POST /calls {same id, same body}
  API-->>You: 200 (nothing new created)
  You->>API: POST /calls {same id, different body}
  API-->>You: 409 id-conflict
  You->>API: PATCH (no If-Match)
  API-->>You: 428 precondition-required
  You->>API: PATCH If-Match "1"
  API-->>You: 200 ETag "2"
  You->>API: PATCH If-Match "1" again
  API-->>You: 412 stale-revision + current
  You->>API: PATCH that breaks a rule
  API-->>You: 422 invalid-state
```

**Health and auth**

```sh
curl -s $B/health
# {"status":"ok","version":"0.1.0"}

curl -si $B/calls | head -1
# HTTP/1.1 401 Unauthorized
```

**Read**

```sh
curl -s -H "Authorization: Bearer $T" "$B/calls?limit=2"
curl -s -H "Authorization: Bearer $T" "$B/calls?registry_state=after_effective"
curl -s -H "Authorization: Bearer $T" "$B/findings"
```

**Create, and retry safely**

```sh
ID=$(uuidgen | tr A-Z a-z)
BODY="{\"id\":\"$ID\",\"answered\":\"missed\",\"numbers\":[{\"role\":\"displayed\",\"raw_display\":\"(214) 555-0142\"}]}"

curl -si -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' -d "$BODY" $B/calls | head -1
# HTTP/1.1 201 Created

curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' -d "$BODY" $B/calls
# 200

curl -s -X POST -H "Authorization: Bearer $T" -H 'content-type: application/json' -d "{\"id\":\"$ID\",\"answered\":\"answered\"}" $B/calls
# 409 ... "type":"urn:spamlog:problem:id-conflict"
```

**Change, with optimistic locking**

```sh
H=(-H "Authorization: Bearer $T" -H 'content-type: application/json')

curl -s -X PATCH "${H[@]}" -d '{"notes":"x"}' $B/calls/$ID
# 428 precondition-required

curl -si -X PATCH "${H[@]}" -H 'If-Match: "1"' -d '{"notes":"x"}' $B/calls/$ID | grep -i etag
# etag: "2"

curl -s -X PATCH "${H[@]}" -H 'If-Match: "1"' -d '{"notes":"y"}' $B/calls/$ID
# 412 stale-revision, with the current call in "current"

curl -s -X PATCH "${H[@]}" -H 'If-Match: "2"' -d '{"occurred_precision":"exact"}' $B/calls/$ID
# 422 invalid-state: a precise time needs occurred_at
```

**Add history, then delete**

```sh
E=$(uuidgen | tr A-Z a-z)
curl -s -X POST "${H[@]}" -d "{\"id\":\"$E\",\"kind\":\"business\",\"display_name\":\"Lorem LLC\"}" $B/entities

curl -s -X POST "${H[@]}" -d "{\"id\":\"$(uuidgen | tr A-Z a-z)\",\"kind\":\"claimed_company_name\",\"value\":\"Lorem\"}" $B/calls/$ID/observations
# 201, "active": true

curl -s -X POST "${H[@]}" -d "{\"id\":\"$(uuidgen | tr A-Z a-z)\",\"object_entity_id\":\"$E\",\"basis\":\"user_verification\"}" $B/calls/$ID/assertions
curl -s "${H[@]}" $B/calls/$ID
# "attribution": {"state": "verified", ...}

curl -s -o /dev/null -w '%{http_code}\n' -X DELETE -H "Authorization: Bearer $T" -H 'If-Match: "2"' $B/calls/$ID
# 204 (the call is at revision 2 after the PATCH above). Send no content-type on DELETE.
```

**Upload a file**

Start the server with `SPAMLOG_BLOB_DELAY_MS=1500` to see each state; seeded files are
processed first, so wait for those or use a fresh `pnpm seed --reset`.

```sh
ID=$(curl -s "${H[@]}" "$B/calls?limit=1" | jq -r '.items[0].id')
head -c 50000 /dev/urandom > lorem.m4a
S=$(shasum -a 256 lorem.m4a | cut -d' ' -f1)
curl -s -X POST "${H[@]}" -d "{\"id\":\"$(uuidgen | tr A-Z a-z)\",\"sha256\":\"$S\",\"size_bytes\":50000,\"original_filename\":\"lorem.m4a\"}" $B/calls/$ID/evidence
# 201, "preservation": "awaiting_upload"

curl -s -i -X PUT -H "Authorization: Bearer $T" --data-binary @lorem.m4a $B/blobs/$S
# 202, location: /blobs/<sha>, retry-after: 1, "state": "received"

curl -s -H "Authorization: Bearer $T" $B/blobs/$S | jq .state
# received → verified → preserved → backed_up as you repeat it

curl -s -H "Authorization: Bearer $T" -o back.m4a $B/blobs/$S/content && cmp back.m4a lorem.m4a && echo same
```

## 3. End to end with the phone

```mermaid
sequenceDiagram
  autonumber
  participant L as Laptop terminal
  participant W as Web app
  participant P as Phone

  L->>L: pnpm seed --reset
  L->>L: pnpm dev → prints LAN address
  W->>W: opens signed in (token from .env)
  W->>W: Account → Pair a phone → code
  P->>P: Sync → save address, enter code
  P->>P: Mock data (50 reports)
  P->>P: Sync now
  W->>W: Calls: 50 more calls appear
  P->>P: Flush data → Mock only
  P->>P: Sync now
  W->>W: those 50 are gone, seeded calls remain
```

### Setup

```sh
npx pnpm seed --reset
npx pnpm dev
```

The laptop and phone must be on the same network. If the phone has an old build, install the
current one first with the phone plugged in:

```sh
npx pnpm phone
```

### Checklist

| # | Do | Expect |
|---|---|---|
| 1 | Open http://localhost:5173 | Calls page with 50 calls, no sign-in |
| 2 | Calls, scroll to the oldest | Calls from before the seeded registration took effect show ⚠ Before DNC |
| 3 | Patterns | Three companies, each with its call count, red counts after DNC, and its calls |
| 4 | Account → Pair a phone → Get a code | `XXXX-XXXX` code, valid 10 minutes |
| 5 | Phone: Sync → save the address `pnpm dev` printed, enter the code | Shows paired |
| 6 | Phone: Mock data | 50 reports on the home screen; Sync button shows a count |
| 7 | Phone: Sync now | Count drops to 0 |
| 8 | Web: reload Calls | 100 calls |
| 9 | Phone: report a call by hand, all the way to Done, then Sync now | It appears on the web with the number normalized |
| 10 | Phone: open that report → Delete report → Sync now | Gone on the web |
| 11 | Phone: Flush data → Mock only → Sync now | Web back to the 50 seeded calls plus anything else you kept |
| 12 | Web: Account → Do Not Call → add a registration dated earlier than the seeded one | Fewer calls show ⚠ Before DNC |
| 13 | Curl Wizard → Add a call, run the command, then Phone: Sync now | The call shows on the phone, with its company colored |
| 14 | Curl Wizard → Delete a call (that one), run it, then Phone: Sync now | Gone from the phone |
| 15 | Web: Account → Developer → Flush mock data, then Phone: Sync now | Seeded and web mock calls are gone from both; the phone's own reports stay |
| 16 | Phone: Mock data → Sync now | Sync shows Files sent; file badges on a report read Backed up |
| 17 | Web: open one of those calls | Its files read Backed up, with Download; the download plays the beep |
| 18 | Curl Wizard → Upload a recording, pick any file, run the commands | 202 with a Location, then the status; the file shows on the call |

### Things worth trying to break

```mermaid
mindmap
  root((Try))
    Offline
      Airplane mode, report a call, Sync later
      Stop pnpm dev mid sync, then sync again
      Stop pnpm dev mid upload processing, start it, poll the file
    Conflicts
      Edit the same call on the web API and phone
      Expect one failed op you can Retry or Discard
    Pairing
      Reuse a code
      Wait 10 minutes, then use a code
      Pair the same phone name twice; the old token stops working
    Data
      Missed call skips the conversation steps
      Unknown time stays unknown, never guessed
      Delete a company that has corrected attributions
```

### Useful commands while testing

```sh
npx pnpm run token list               # devices and whether they're revoked
npx pnpm run token revoke <name>      # the phone's next sync should fail with a clear reason
npx pnpm seed --calls 300 --reset # a bigger dataset for paging
```

Only one process can open the database, so stop `pnpm dev` before `seed` or `token`.
