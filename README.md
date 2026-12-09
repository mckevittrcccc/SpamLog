# SpamLog

For project report, see /API_DESIGN_REFLECTION.md .

Personal, adversarial CRM for documenting suspected spam calls. Brief: `notes/Project_Brief.md`.

**Test it:** start with *Run it* below, then follow `notes/How_to_Test_It.md` (curl commands
and a click-through checklist for the web app and phone).

Also in `notes/`: How_It_Works, Writing_a_Client (a new frontend against this API) and
Replacing_the_Server (what a rewritten server must do for the current clients).

## Layout

```
apps/server       HTTP API (Fastify), Postgres migrations, CLI for seeding and tokens
apps/web          React + Vite web app for browsing calls, companies and patterns
apps/mobile       Expo (SDK 58) Android app: guided intake, local SQLite, evidence import, sync
packages/api      HTTP contract: request/response schemas and problem types
packages/domain   enums, zod record schemas, state machines, attribution, pattern rules
packages/synth    seeded synthetic dataset (the 50-call scenario)
```

## Run it

Requires Node 22.13 or later (the phone tests use Node's built-in SQLite). No database install: development uses PGlite, an embedded Postgres
stored in `apps/server/.data/` (gitignored).

```sh
npx pnpm install
npx pnpm seed              # 50 synthetic calls
npx pnpm seed --calls 120  # any size; add --reset to start over
npx pnpm dev               # API on :3000 and web app on :5173
```

- Web app: http://localhost:5173, signed in automatically with the token in `.env`.
- The token: the first run adds `SPAMLOG_TOKEN` to `.env` in the repo root (gitignored); the
  server accepts it on every start, so it survives `seed --reset`. For curl, `source .env` and
  use `$SPAMLOG_TOKEN`. To replace it, delete that line and restart. Phones pair for their own.
- API docs: http://localhost:3000/docs (spec at `/openapi.json`).
- `pnpm dev` listens on the local network so the phone can reach the API, and prints the
  address to use. `pnpm dev:server` runs the API alone.
- `pnpm run token create <name>`, `pnpm run token revoke <name>`, `pnpm run token list` manage other tokens.
  Only one process can open the database, so stop `pnpm dev` before seeding or managing tokens.

### Phone

1. In the web app, open **Account → Pair a phone** and get a code.
2. On the phone, open **Sync**, save the address `pnpm dev` printed (e.g. `http://192.168.1.20:3000`),
   and enter the code. The phone gets its own token.
3. **Sync now** pushes every queued change in order, uploads the bytes of files whose records the
   server now has, then pulls what changed elsewhere (the web, the API, Do Not Call registrations). A record with an unsent change keeps the phone's version
   until that change is sent or discarded. **Mock data** on the phone queues 50 synthetic reports
   like real ones; **Flush → Mock only** queues their deletes.

The phone and laptop must be on the same network.

### Files

Recordings are uploaded in two parts: the record (`POST /calls/{id}/evidence`, or a phone sync)
and the bytes (`PUT /blobs/{sha256}`). The upload answers **202** with a `Location` as soon as
the bytes are on disk; the server then checks the hash, stores a copy and backs it up, one
step at a time, and `GET /blobs/{sha256}` reports how far it got (with `Retry-After` while work
remains). Files live in `apps/server/.data/blobs`, the backup in `apps/server/.data/backup`
(set `SPAMLOG_BACKUP_DIR` to put it on another drive). `SPAMLOG_BLOB_DELAY_MS=1500 pnpm dev`
pauses before each step, to watch the states change. Deleting the last record of a file
deletes its bytes and backup.

### API conventions

- Every route except `/health` and `/pairings/claim` needs `Authorization: Bearer <token>`.
  Tokens are stored hashed; each device has its own.
- Calls and companies: `GET`, `POST`, `PATCH` and `DELETE` on `/calls` and `/entities`.
  History under a call is only ever added to: `POST /calls/{id}/observations` (what was said or
  documented) and `POST /calls/{id}/assertions` (which company, and why); a correction is a new
  one with `supersedes_id`. Deleting a call also deletes its history; deleting a company removes
  every link to it.
- `GET /sync/pull?after=<cursor>` returns changes made elsewhere since the cursor (current row for
  inserts and edits, or a delete), leaving out the device's own pushes.
- `POST /sync/push` takes a device's queued ops in order and answers 200 with a result per op
  (`applied`, `duplicate`, `conflict`, `rejected`), stopping at the first one not applied.
- Errors are `application/problem+json` (RFC 9457). Clients branch on `type`:
  `invalid-request` 400 (the request itself is wrong), `unauthenticated` 401, `not-found` 404,
  `id-conflict` 409, `stale-revision` 412, `payload-too-large` 413, `invalid-state` 422 (valid
  request, but the result would break a rule), `precondition-required` 428.
- Clients choose record IDs, so creates are safe to retry: the same ID and body returns the
  existing record with 200; the same ID with a different body is 409.
- Reads return `ETag` (the revision). Changes and deletes require `If-Match` (`*` for any revision); a stale one gets 412 with the
  current record in `current`, and nothing is written.
- Lists page with an opaque `next_cursor`.
- Every call carries `registry_state`: where it falls relative to the earliest recorded
  Do Not Call registration (`before_registration`, `waiting_period` for the 31 days after,
  `after_effective`, `time_unknown`, or `no_registration`). It is computed on read and filterable
  on `GET /calls`. Registrations are managed at `/dnc-registrations` and under the web app's
  Account tab, which marks calls from before the registration took effect as "⚠ Before DNC".
  `pnpm seed` adds one so the synthetic calls include both kinds.

### Spec

`apps/server/openapi.json` is generated from the route schemas (`pnpm gen:openapi`) and served
at `/openapi.json`. Tests fail if the committed file is stale, check every response against it
with an independent validator (Ajv), and fail if any documented status of any operation is
never produced.

## Commands

```
npx pnpm test        # every package; Postgres tests run in-process on PGlite
npx pnpm typecheck
npx pnpm gen:sql     # regenerate SQL enums, rule functions and state triggers from packages/domain
npx pnpm gen:openapi # regenerate apps/server/openapi.json
npx pnpm synth [seed]  # write packages/synth/out/dataset.json
npx pnpm apk         # build the sideloadable Android APK (setup below)
npx pnpm phone       # build, install on the USB-connected phone and open the app
```

## Android APK without Android Studio

One-time setup (macOS, Homebrew). The SDK, NDK and Gradle caches take several GB.

```sh
brew install --cask android-commandlinetools

# add to ~/.zshrc (sdkmanager needs a JDK; `pnpm phone` finds its own)
export ANDROID_HOME=$HOME/Library/Android/sdk
export PATH=$PATH:$ANDROID_HOME/platform-tools

# then, in a new shell
yes | sdkmanager --sdk_root="$ANDROID_HOME" --licenses
sdkmanager --sdk_root="$ANDROID_HOME" "platform-tools" "platforms;android-36"
```

Gradle downloads any other SDK pieces it needs (build tools, NDK, CMake) on the first build.

Build and install on a phone plugged in over USB (USB debugging on):

```sh
npx pnpm install
npx pnpm phone
```

Or build only, with `npx pnpm apk`. Both use `ANDROID_HOME` (default `~/Library/Android/sdk`). They use JDK 17 from `JAVA_HOME` or
`/usr/libexec/java_home`, or download one into `~/.gradle/jdks` on first run, clear state left by
interrupted builds, and fetch Maven Central artifacts from Google's mirror first
(`apps/mobile/scripts/maven-mirror.init.gradle`), falling back to Maven Central.

`pnpm apk` runs `expo prebuild` (generates `apps/mobile/android/`, which is not source) and
`./gradlew assembleRelease` for arm64 phones. Output:

```
apps/mobile/android/app/build/outputs/apk/release/app-release.apk
```

Without USB: copy the APK to the phone and open it (allow "install unknown apps" for your file app).

The release build is signed with the template's debug key, which is fine for sideloading;
later builds install over earlier ones and keep the app's data. Uninstalling deletes anything
not yet synced.

## Developer buttons

Phone home screen:

- **Mock data** adds the synthetic 50-call scenario dated over the past week. Text is
  generated lorem ipsum; recordings are 8 kHz WAV beeps of 1–5 KB. Mock records sync like real
  ones and are listed in the phone's `mock_records`.
- **Flush data** asks *Mock only* (removes mock records and their files, and syncs the deletes)
  or *Delete all* (every record and file on the phone only; asks again if any non-mock records
  exist).

Web app, Account → Developer (`POST` / `DELETE /dev/mock-data`):

- **Mock data** adds 50 synthetic calls on the server, dated over the past week.
- **Flush mock data** deletes every call and company made by that button or by `pnpm seed`
  (listed in the server's `mock_records`), and nothing else. Phones remove them on their next
  sync.

## Rules the code enforces

- Enums, assertion shapes, basis→status rules and state machines are defined once in
  `packages/domain`. `0001_generated_types.sql` and `0003_generated_triggers.sql` are
  generated from them; a test fails if they are stale.
- Observations, assertions, evidence and custody events are immutable (Postgres and phone
  SQLite). Corrections are new rows with `supersedes_id`; turning an observation off writes a
  retraction.
- The phone's Delete buttons (report, file, company) are the one exception: they run in a
  purge transaction (`apps/mobile/src/data/purge.ts`). Records never sent are removed with
  their queued ops; records already sent get a delete queued instead.
- Attribution is computed (`attributeCalls`), never stored. Superseded and rejected
  assertions drop out; two live entities for one call is `conflicting`.
- Imported files are copied into app storage, SHA-256 hashed natively on both source and
  copy, and refused if they differ. The original is never modified.
- Every local write is queued in an outbox and pushed in order by Sync.
- Unknown is `NULL` plus an explicit precision or tri-state, never a default value.
- Placeholder text in synthetic data is generated from lorem ipsum words.
