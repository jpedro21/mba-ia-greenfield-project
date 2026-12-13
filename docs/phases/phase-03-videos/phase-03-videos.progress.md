# Phase 03 — phase-03-videos — Progress

**Status:** completed
**SIs:** 17/17 completed
**Branch:** `feature/phase-03-videos`

## Verification results (full phase, run at the end — and re-run in the post-review pass)

| Check | Command | Result |
|---|---|---|
| Backend unit + integration | `docker compose exec nestjs-api npm test -- --runInBand --forceExit` | **44/44 suites, 283/283 tests pass** — repeated 3× consecutively with the `video-worker` container running |
| E2E | `docker compose exec nestjs-api npm run test:e2e` | **3/3 suites, 52/52 tests pass** |
| Type check | `docker compose exec nestjs-api npx tsc --noEmit` | clean (exit 0) |
| Build | `docker compose exec nestjs-api npm run build` | exit 0 |
| Compose stack | `docker compose ps` | all 6 services up; `video-worker` running the real worker |
| Lint | `docker compose exec nestjs-api npm run lint` | **FAILS — pre-existing, see follow-up 1** |
| Worker container E2E | job published on the queue, consumed by the `video-worker` container | video reached `ready` in `db` with metadata + thumbnail |

Note: the plan's Deliverables list this as "compose services healthy" plus the suite/typecheck/build
gates. Everything above passes except lint, which was already failing before this phase's first
commit (measured, not assumed).

A post-review pass added one test and one configuration seam — see "Post-review additions" below.
`npm test` is quoted with `--forceExit` because the run otherwise finishes and never exits (the open
handle is pre-existing — follow-up 11). Without stopping the `video-worker` container the suite is
deterministic too; before the namespace fix it was not (follow-up 12 records the mechanism).

## Post-review additions

Three changes came out of a follow-up review run (no SI was reopened — two are tests/tooling and one
is documentation):

1. **A 10 GB simulation test.** The phase's ceiling was only covered by a *declared* size
   (`videos.service.spec.ts` rejects `MAX_FILE_SIZE_BYTES + 1`, accepts `MAX_FILE_SIZE_BYTES`), and
   the only artifact exercising a real 10 GiB payload is the host script
   `scripts/upload-10gb.sh`. `videos.service.integration-spec.ts` now plans and mints the entire
   10 GB part set — 160 parts of 64 MiB, 160 distinct presigned URLs, 160 ledger rows, and a
   resumption view reporting all 160 pending — without moving a byte. That is the real 10 GB path
   through this API: the client slices the file and PUTs parts straight to storage, so the API's work
   scales with the part count, not the payload. Suites that actually stream 10 GB would add minutes
   to every run for no extra coverage.
2. **Queue namespace isolation (`QUEUE_PREFIX`, default `bull`).** `redisConfig` now exposes BullMQ's
   key prefix, `QueueModule` applies it to both the shared connection options and its `QueueEvents`
   instance, and the six queue-touching suites claim a private namespace via
   `src/test/queue-prefix.ts`. Reason: the always-on `video-worker` container competes for every job a
   suite publishes, and since the suites run against the same database it also writes the rows under
   assertion — a `queue.integration-spec.ts` job meant for the in-process stand-in consumer was picked
   up by the container instead, failed, and rejected `waitUntilFinished` (reproduced under
   `--detectOpenHandles`). With a private prefix the container stays out of every test's way while
   remaining up, and the suites' own workers do the work deterministically. Production behaviour is
   unchanged (the default prefix is `bull`, and `QUEUE_PREFIX` is declared in `env.validation.ts`).
3. **A runbook — `video-upload-runbook.md` (this folder).** Bringing the stack *and* the API server
   up, the whole flow in `curl` (register → confirm via Mailpit → login → draft → part URLs → PUT →
   completion → polling → ranged playback), how to simulate a 10 GB file (sparse zeros vs a real
   10 GiB video, the 160-part arithmetic, and the resumption view), the error cases, the sweeper, and
   troubleshooting. Every command and every sample output in it was executed and verified while
   writing it. That verification caught a defect in `scripts/upload-10gb.sh`: it extracted the
   confirmation token from Mailpit's *list* endpoint, which returns only a snippet — the link lives in
   the message body. It now fetches `/api/v1/message/{ID}` and matches the `confirm-email?token=…`
   URL, verified against a live mailbox.

## Per-SI state

All 17 SIs are implemented with their planned test files. `Tests` below records the SI's own suite
files and that they pass in the full run.

### SI-03.1 — Infra: Compose Services for Storage, Queue, and Worker
- **Status:** completed · **Tests:** no tests (AC verified directly: `storage`/`redis`/`video-worker`
  up, S3 API 200 on :9000, console 200 on :9001, `redis-cli ping` → PONG)
- **Observations:** `Dockerfile.dev` gained `base`/`api`/`worker` stages with `ffmpeg` in the **shared
  base** (the Deliverables require the real-ffmpeg specs to run under `docker compose exec nestjs-api
  npm test`). `.env.example` could not be updated — the harness denies that gitignored file even with
  the user's OK and the Bash hook blocks commands naming it; the keys live as comments beside the
  `storage`/`redis` services in `compose.yaml`, with Joi defaults so a bare checkout still boots.

### SI-03.2 — Storage Module: Dual S3 Clients, Bucket Bootstrap, and Presigning Helpers
- **Status:** completed · **Tests:** `storage.service.spec.ts`, `storage.service.integration-spec.ts`
- **Observations:** checksum calculation/validation pinned to `WHEN_REQUIRED` (the SDK default signs
  checksum params that MinIO-family storage rejects on presigned part uploads). Lifecycle bootstrap is
  best-effort — see follow-up 3.

### SI-03.3 — Video Entity, Public Identifier Generation, and Migration
- **Status:** completed · **Tests:** `public-id.util.spec.ts`, `video.entity.integration-spec.ts`,
  `migrations/videos-migration.integration-spec.ts`
- **Observations:** migration generated by the CLI (`1797185055841-CreateVideos`). The shared
  `database/migrations.integration-spec.ts` was made comprehensive and now also drops the enum types:
  Postgres keeps a type after its table is dropped, so its old table-only reset could never re-apply
  `CreateAuthTokens` — that was the pre-existing failure found at baseline, and it had left the
  `migrations` ledger empty while the tables existed.

### SI-03.4 — UploadSession and UploadPart Entities and Migration
- **Status:** completed · **Tests:** `upload-session.entity.integration-spec.ts`,
  `upload-part.entity.integration-spec.ts`
- **Observations:** the CLI's spurious churn on the existing `videos` enum/index was stripped after
  verifying the live schema already matches the entity. Re-running `migration:generate` still proposes
  those rename cycles — TypeORM cannot confirm enum equality, so it re-proposes them for every enum
  and named composite index. Cosmetic and project-wide.

### SI-03.5 — Queue Registration and QueueEvents Wiring
- **Status:** completed · **Tests:** `queue.module.spec.ts`, `queue.integration-spec.ts`
- **Observations:** `@nestjs/bullmq` must be **v11** with **bullmq v5** on this stack: v12 ships
  ESM-only (`dist/index.js` uses `export`), which the project's CJS Jest setup cannot load — it broke
  every suite touching the queue, including pre-existing ones. `QueueEvents` is provided under a token
  and closed by a companion provider (a factory provider is not owned by `@nestjs/bullmq`).
  The backoff carries an explicit base `delay` — see follow-up 4. The queue's Redis namespace is
  configurable (`QUEUE_PREFIX`) so a suite can keep the always-on worker container out of its jobs —
  see "Post-review additions".

### SI-03.6 — POST /videos — Draft Pre-Registration and Multipart Initiation
- **Status:** completed · **Tests:** `videos.service.spec.ts`, `videos.service.integration-spec.ts`
- **Observations:** the integration spec also plans and mints the full 10 GB part set (160 parts) —
  see "Post-review additions".

### SI-03.7 — GET /videos/:publicId — Status Read and Ownership Check
- **Status:** completed · **Tests:** same two files
- **Observations:** `ChannelsService.findByUserId` added (reading through the existing `DataSource`, so
  the existing channel spec's direct construction still works). A caller without a channel throws the
  new `CHANNEL_NOT_FOUND` (404) — a code the Error Catalog did not enumerate (follow-up 5).

### SI-03.8 — GET /videos/:publicId/upload-session — Upload Resumption
- **Status:** completed · **Tests:** same two files
- **Observations:** storage's `ListParts` is authoritative; the ledger explains reservations that never
  arrived. `ListParts` paginates past 1000 parts.

### SI-03.9 — POST /videos/:publicId/upload-parts — Presigned Part URL Minting
- **Status:** completed · **Tests:** same two files
- **Observations:** integration specs repoint `S3_ENDPOINT_PUBLIC` at the Compose service name so a
  presigned URL resolves from inside the container.

### SI-03.10 — POST /videos/:publicId/upload-complete — Finalization and Job Publication
- **Status:** completed · **Tests:** same two files
- **Observations:** the ledger is verified against storage (part numbers and etags, compared
  quote-insensitively); `size_bytes` is reconciled from storage's part sizes. This spec pauses the
  queue in `beforeAll` and resumes in `afterAll` (belt-and-braces on top of its private namespace,
  above), so a running `video-worker` container can never consume the job before the test inspects it
  — otherwise the assertion is racy.

### SI-03.11 — Metadata Extraction with ffprobe
- **Status:** completed · **Tests:** `ffprobe.service.spec.ts`, `ffprobe.service.integration-spec.ts`
- **Observations:** the parser is a pure function, unit-testable without spawning; `runBinary`
  preserves exit code and stderr for `failure_reason` (TD-08).

### SI-03.12 — Thumbnail Generation with ffmpeg
- **Status:** completed · **Tests:** `thumbnail.service.spec.ts`, `thumbnail.service.integration-spec.ts`
- **Observations:** takes `channelId`/`publicId` (needed for the key) plus a frame offset; the processor
  passes `min(1, duration / 2)` so a clip shorter than a second still yields a frame.

### SI-03.13 — Video Processor: Consumption, Orchestration, and Failure Policy
- **Status:** completed · **Tests:** `video.processor.spec.ts`, `video.processor.integration-spec.ts`
- **Observations:** final-attempt detection is `attemptsMade + 1 >= opts.attempts`, verified against
  BullMQ's source (`attemptsMade` increments only after `moveToFailed`, so during the running attempt
  it excludes itself). **The source fetch is inside the guarded block** — it sat outside the plan's
  sketch, which meant a storage outage or a missing object bypassed the failure policy entirely and left
  the video in `processing` forever. The integration test (which fails a video by publishing a job for
  a key with no object) is what caught it.

### SI-03.14 — Stale-Upload Sweeper and Job Scheduler
- **Status:** completed · **Tests:** `upload-sweeper.processor.spec.ts`,
  `upload-sweeper.processor.integration-spec.ts`
- **Observations:** `UploadSweeper` is an injectable service, not its own `@Processor`, keeping the
  plan's file name. `@nestjs/bullmq` creates one BullMQ Worker per processor class, so two `@Processor`
  classes on `video-processing` would be two competing consumers and a sweep job could be consumed by
  the video worker and complete without sweeping; TD-13's own design is that the worker's existing
  processor handles the sweep, so `VideoProcessor` dispatches by job name and rejects unknown names
  loudly. A storage failure during an abort skips the session rather than leaking its parts.
  `getJobSchedulers()` exposes the identifier as `key`, not `id`.

### SI-03.15 — Worker Entrypoint and ffmpeg-Bearing Worker Image
- **Status:** completed · **Tests:** no tests (AC verified in the container)
- **Observations:** `AppConfigModule` and `DatabaseModule` extracted so the API and worker cannot drift.
  `VideosProcessingModule` registers `User` and `Channel` alongside the video trio: TypeORM builds
  metadata for the transitive closure of every declared relation, and omitting them crashed the worker
  with `EntityMetadataBuilder.computeInverseProperties`. Verified: `ffmpeg`/`ffprobe` present in the
  worker image, no exposed port, worker boots and consumes queue jobs.

### SI-03.16 — GET /videos/:publicId/playback-url — Presigned Delivery
- **Status:** completed · **Tests:** `videos.service.spec.ts`, `videos.service.integration-spec.ts`
- **Observations:** `inline` is signed without `response-content-disposition`; only `attachment` adds one.

### SI-03.17 — Integration Tests for the Asynchronous Pipeline under Compose
- **Status:** completed · **Tests:** `videos.pipeline.integration-spec.ts`,
  `processing/upload-sweeper.pipeline.integration-spec.ts`
- **Observations:** fixtures are generated with the container's real `ffmpeg` using native encoders
  (`mpeg4`/`aac`), so no external codec library is needed. The sweep is exercised through the queue
  (published job → worker dispatch → sweeper), not by calling the sweep method directly.

## Follow-ups (not acted on — outside this phase's scope)

1. **`npm run lint` still fails, and it did before this phase.** `npx eslint test/auth.e2e-spec.ts`
   (untouched, committed) reports 48 errors on its own; the baseline total is 191 problems across 11
   pre-existing files: `test/auth.e2e-spec.ts`, `src/auth/auth.service.integration-spec.ts`,
   `src/auth/auth.service.spec.ts`, `src/channels/channels.service.spec.ts`,
   `src/channels/channels.service.ts` (6, all inside the pre-existing `isPgUniqueViolationOnColumn`
   helper), `src/common/filters/domain-exception.filter.spec.ts`,
   `src/common/filters/validation-exception.filter.spec.ts`,
   `src/config/env.validation.integration-spec.ts`, `src/mail/mail.service.integration-spec.ts`,
   `src/test/create-test-data-source.ts`, `src/users/users.service.integration-spec.ts`.
   New code adds ~19 more of the identical pattern (untyped `jest.Mock` call indexing) in five video
   spec files. Clearing it is its own task.
2. **The environment had no environment.** `nestjs-project/.env` does not exist and none of the eight
   required keys were set, so every suite building `AppModule` failed `ConfigModule.forRoot` validation
   before any change here (52/52 e2e and two other suites red). Fixed with the user's approval by
   declaring dev defaults in `compose.yaml` via `${VAR:-…}`, which a real `.env` still overrides. The
   `migrations` ledger was found empty while its tables existed, and was repaired by recording the two
   migrations that had already run.
3. **TD-01's runtime cannot implement the lifecycle rule SI-03.2 specifies.** `pgsty/silo` rejects a
   rule containing only `AbortIncompleteMultipartUpload` (`InvalidArgument`) and silently drops that
   action when combined with `Expiration` (verified by direct probe). The bootstrap logs a warning
   instead of failing boot, so the criterion "the bucket carries the AbortIncompleteMultipartUpload
   lifecycle rule" is **unmet on this image**; orphan reclamation rests on TD-13's sweeper.
4. **The exponential backoff needed a base delay.** `backoff: { type: 'exponential' }` with no `delay`
   left retries unscheduled in practice; the constant now carries `delay: 1000`, and the queue spec
   asserts it. Verified by a passing 3-attempt failure test.
5. **`CHANNEL_NOT_FOUND` (404) is an addition to the Error Catalog** for an authenticated user with no
   channel.
6. **TD-04's own note requires bucket CORS exposing `ETag`** or a browser cannot read the part
   identifier after a direct-to-storage PUT. No SI covers it — needed by the phase that lands the
   upload UI.
7. **The global `ThrottlerGuard` (10 requests/60s) applies to `/videos`**, so the `/plan-test-specs`
   e2e suites must clear throttler storage in `beforeEach`, as `test/auth.e2e-spec.ts` does.
8. **Six `**Test Specs:** _pending /plan-test-specs_` placeholders remain** (SI-03.6 → SI-03.10 and
   SI-03.16) for the HTTP-layer specs that stage authors.
9. Integration suites leave completed source objects and some open multipart uploads in the shared test
   bucket — the phase defines no object-deletion API. Specs that know their keys clean up via
   `src/test/storage-cleanup.ts`.
10. **`nestjs-project/scripts/upload-10gb.sh` is a new dev utility** (not in the plan) that exercises
    the real 10 GB multipart flow from the host.
11. **`npm test` reports its results and then never exits.** Jest finishes the run and idles; the one
    open handle is `CustomGC` from `@css-inline/css-inline`, pulled in by `@nestjs-modules/mailer`'s
    Handlebars adapter (`src/mail/mail.module.ts`), reached from the untouched
    `src/auth/auth.service.integration-spec.ts` (found with `--detectOpenHandles`). Pre-existing and
    unrelated to this phase — it is why every command in the verification table carries `--forceExit`.
    The clean fix is `forceExit: true` in the Jest config, or closing the CSS inliner on shutdown.
12. **Suites leave their job records in Redis.** Each private test namespace (`streamtube-test-*`)
    retains the completed/failed jobs of its last run, and nothing removes them — a
    `queue.obliterate()`/`clean()` in `afterAll` would, but it interacts badly with a suite running
    its own live worker. Dev Redis only, a few hundred keys.
