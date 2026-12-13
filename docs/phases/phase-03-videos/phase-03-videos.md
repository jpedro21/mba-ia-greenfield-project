---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-13T13:20:08-0300"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-13T13:09:26-0300"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-11-16T01:18:38-0300"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver the backend foundation of the video pipeline in `nestjs-project/` — object storage for videos and thumbnails, a background processing queue with a dedicated worker, upload of files up to 10GB with no impact on request-path performance, automatic pre-registration of the video as a draft when the upload starts, automatic processing after upload (duration and metadata extraction with thumbnail generation), a unique URL per video with no conflict between videos, and owner-scoped streaming and download.

---

## Step Implementations

### SI-03.1 — Infra: Compose Services for Storage, Queue, and Worker

**Description:** Start the infrastructure this phase requires — an S3-compatible object storage service, the Redis backing the queue, and the worker container — and declare the environment variables that connect them, always by Compose service name.

**Technical actions:**

- Add the `storage` service to `nestjs-project/compose.yaml` — `pgsty/silo` image (the maintained MinIO fork that keeps the brief's S3 semantics, `phase-03-videos/TD-01`), ports `9000` (S3 API) and `9001` (console), a named volume for its data, `MINIO_*`-compatible root credentials, and a healthcheck; `nestjs-api` and `video-worker` depend on it
- Add the `redis` service to `nestjs-project/compose.yaml` — `redis:8-alpine` image (BullMQ requires Redis 6.2+, `phase-03-videos/TD-03`) with a healthcheck; reached as `redis`, never `localhost`
- Add the `video-worker` service to `nestjs-project/compose.yaml` — built from the worker image target declared in SI-03.15, no exposed port, depending on `db`, `storage`, and `redis` (`phase-03-videos/TD-07`)
- Declare in `nestjs-project/.env.example` the keys `S3_ENDPOINT_INTERNAL` (`http://storage:9000`), `S3_ENDPOINT_PUBLIC` (`http://localhost:9000`), `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_REGION`, `S3_FORCE_PATH_STYLE`, plus `REDIS_HOST=redis` and `REDIS_PORT=6379` (`phase-03-videos/TD-02`, `phase-03-videos/TD-03`)

**Tests:** _(empty — Infra)_

**Dependencies:** None

**Acceptance criteria:**

- `docker compose up -d` brings `storage`, `redis`, and `video-worker` up with status running, with no regression on `db` and `mailpit` (`docker compose ps`)
- The S3 API answers on `http://localhost:9000` and the storage console on `http://localhost:9001`
- `docker compose exec redis redis-cli ping` returns `PONG`
- No connection variable uses `localhost` as a service host — storage, queue, and database are all resolved by Compose service name

---

### SI-03.2 — Storage Module: Dual S3 Clients, Bucket Bootstrap, and Presigning Helpers

**Description:** Build the storage module that isolates every interaction with object storage — two clients bound to different endpoints, the phase's key layout, the bucket bootstrap, and the presigning helpers — keeping video bytes out of the API byte path.

**Technical actions:**

- Create `src/config/storage.config.ts` with a `registerAs('storage', ...)` factory exposing the `S3_*` keys, and extend the Joi schema in `src/config/env.validation.ts` (`phase-03-videos/TD-02`; config convention inherited from Phase 01)
- Create `src/storage/storage.module.ts` and `src/storage/storage.service.ts` with two `S3Client` instances — the **internal** client bound to `S3_ENDPOINT_INTERNAL` (every object operation) and the **signing** client bound to `S3_ENDPOINT_PUBLIC` (used only by `@aws-sdk/s3-request-presigner`) — both carrying the `S3_*` credentials and `forcePathStyle: true` (`phase-03-videos/TD-02`)
- Bootstrap storage in `onModuleInit` — idempotent `CreateBucket` for `S3_BUCKET` and `PutBucketLifecycleConfiguration` with the `AbortIncompleteMultipartUpload` rule (`phase-03-videos/TD-02`)
- Implement the service's object operations: `CreateMultipartUpload`, `ListParts`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `HeadObject`, and `PutObject` (`phase-03-videos/TD-02`)
- Implement the key and URL helpers: `buildSourceKey(channelId, publicId, originalFilename)` and `buildThumbnailKey(channelId, publicId)` for the decided layout (`videos/{channelId}/{publicId}/source.{ext}` and `.../thumbnail.jpg`), plus `signUploadPart(...)` and `signGetObject(key, disposition)` delegating to the signing client (`phase-03-videos/TD-02`, `phase-03-videos/TD-04`, `phase-03-videos/TD-09`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.spec.ts` | Unit | `buildSourceKey` / `buildThumbnailKey` produce the decided layout, preserve `original_filename`'s extension, and handle names without one |
| `src/storage/storage.service.integration-spec.ts` | Integration | Against the real Compose storage: bucket + lifecycle rule bootstrap, the `CreateMultipartUpload` → `ListParts` → `CompleteMultipartUpload` cycle, and a presigned `GetObject` URL answering `206` to `Range` |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- On API boot the `S3_BUCKET` bucket exists and carries the `AbortIncompleteMultipartUpload` lifecycle rule
- Every object operation is signed with `S3_ENDPOINT_INTERNAL`; every presigned URL is signed with `S3_ENDPOINT_PUBLIC`
- A presigned `GetObject` URL accepts `Range` requests and returns `206 Partial Content`
- Keys follow exactly `videos/{channelId}/{publicId}/source.{ext}` and `videos/{channelId}/{publicId}/thumbnail.jpg`

---

### SI-03.3 — Video Entity, Public Identifier Generation, and Migration

**Description:** Model the video as the phase's first-class resource — the entity carrying the status lifecycle and every metadata field the processor fills, the generator of the external identifier, and the matching migration.

**Technical actions:**

- Create `src/videos/video.entity.ts` with the columns of the `#### Video` spec — `public_id` (unique), `channel_id` (FK → `channels.id`), `original_filename`, `source_key`, `thumbnail_key`, `status` (enum, default `'draft'`), `size_bytes`, `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec`, `failure_reason`, `processed_at`, `created_at`, `updated_at` (`phase-03-videos/TD-08`, `phase-03-videos/TD-11`, `phase-03-videos/TD-12`)
- Create `src/videos/public-id.util.ts` — `generatePublicId(): string` encoding random `node:crypto` bytes as `base64url`, adding no dependency and so no exposure to the Node 25 `engines` mismatch affecting nanoid v6 (`phase-03-videos/TD-11`)
- Create the migration for the `videos` table with the `(public_id)` unique, `(channel_id)`, and composite `(status, created_at)` indexes, and register the entity in `VideosModule` with `autoLoadEntities` (`phase-03-videos/TD-12`, `phase-03-videos/TD-13`; TypeORM convention inherited from Phase 01)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/video.entity.integration-spec.ts` | Integration | Default `status = 'draft'`, unique violation on `public_id`, FK to `channels`, and nullability of the metadata fields |
| `src/videos/migrations/videos-migration.integration-spec.ts` | Integration | Migration applies (table plus the three indexes) and reverts against the real database |
| `src/videos/public-id.util.spec.ts` | Unit | `generatePublicId` emits `base64url` without `+`, `/`, or `=`, and consecutive batches do not collide |

**Dependencies:** None

**Acceptance criteria:**

- The migration applies against `db` and creates `videos` with the three declared indexes
- Saving a video without an explicit `status` persists `status = 'draft'`
- Two rows sharing a `public_id` violate the unique constraint
- `generatePublicId()` returns a `base64url` string containing none of `+`, `/`, or `=`

---

### SI-03.4 — UploadSession and UploadPart Entities and Migration

**Description:** Persist the upload session state server-side — the record that makes a 10GB upload resumable across reloads and that makes abandoned-upload reconciliation and cleanup implementable.

**Technical actions:**

- Create `src/videos/upload-session.entity.ts` with the columns of the `#### UploadSession` spec — `video_id` (FK, unique), `upload_id`, `object_key`, `part_size`, `status` (enum, default `'uploading'`), `expires_at` (`phase-03-videos/TD-04`, `phase-03-videos/TD-05`)
- Create `src/videos/upload-part.entity.ts` with the columns of the `#### UploadPart` spec and the unique index `(upload_session_id, part_number)` (`phase-03-videos/TD-05`)
- Create the migration for both tables with the `(video_id)` unique and composite `(status, expires_at)` indexes the sweep queries (`phase-03-videos/TD-13`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/upload-session.entity.integration-spec.ts` | Integration | Default `status = 'uploading'`, unique `video_id`, non-null `expires_at`, and the `(status, expires_at)` index existing |
| `src/videos/upload-part.entity.integration-spec.ts` | Integration | Default `status = 'pending'`, unique `(upload_session_id, part_number)`, and the migration creating both tables |

**Dependencies:** SI-03.3

**Acceptance criteria:**

- The migration creates `upload_sessions` and `upload_parts` with the declared indexes
- Two parts sharing a `part_number` inside one session violate the unique constraint
- An `UploadSession` saved without an explicit `status` persists `'uploading'`

---

### SI-03.5 — Queue Registration and QueueEvents Wiring

**Description:** Register the `video-processing` queue in the API process with the job options the phase's failure policy requires, plus the `QueueEvents` handle that lets tests await a job's completion deterministically.

**Technical actions:**

- Create `src/config/redis.config.ts` with a `registerAs('redis', ...)` factory (`REDIS_HOST` resolving to the Compose service name `redis`, `REDIS_PORT`) and extend the Joi schema (config convention inherited from Phase 01; service-name host per the root `CLAUDE.md`)
- Register `BullMQModule.forRootAsync` with the Redis connection and `registerQueue({ name: 'video-processing', defaultJobOptions: { attempts: 3, backoff: { type: 'exponential' } } })` using `@nestjs/bullmq` and `bullmq` (`phase-03-videos/TD-03`, `phase-03-videos/TD-12`)
- Provide the `QueueEvents` instance for `video-processing` — deterministic completion awaits use `queueEvents.waitUntilReady()` plus `job.waitUntilFinished(queueEvents, ttl)` (`phase-03-videos/TD-03`, `phase-03-videos/TD-14`)
- Register the queue module in `AppModule` and import it wherever the API publishes work (`phase-03-videos/TD-03`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/queue/queue.module.spec.ts` | Unit | Module compiles with its configured imports (the module-compilation layer in the testing guide's artifact table) |
| `src/queue/queue.integration-spec.ts` | Integration | Against the real Redis: `QueueEvents` connects, an empty `video-processing` job completes, and `waitUntilFinished` resolves |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- The API boots with the `video-processing` queue registered and connected to the Compose Redis
- Enqueuing a job on `video-processing` and awaiting it with `waitUntilFinished` resolves without timing out
- The queue's default job options declare `attempts: 3` with exponential backoff

---

### SI-03.6 — Endpoint POST /videos — Draft Pre-Registration and Multipart Initiation

**Description:** Pre-register the video as a draft when the upload starts: generate the `public_id`, resolve the source key, open the multipart upload in storage, and record the `UploadSession` — all before a single byte arrives.

**Route:** POST /videos
**Test Specs:** _pending /plan-test-specs_
**Authorization:** Authenticated — the authenticated channel becomes the owner of the created video

**Technical actions:**

- Create `src/videos/dto/create-video.dto.ts` — `original_filename` (`@IsString() @IsNotEmpty() @MaxLength(255)`), `size_bytes` (`@IsInt() @Min(1) @Max(10737418240)`), and optional `mime_type` (`phase-03-videos/TD-04`)
- Implement `VideosService.createDraftUpload(dto, userId)` — resolve the caller's channel, call `generatePublicId()`, build the source key with `buildSourceKey(...)`, call `storageService.createMultipartUpload(...)`, then persist `Video` (`status: 'draft'`) and `UploadSession` (`upload_id`, `part_size`, `expires_at`) inside one transaction, returning `{ public_id, status, upload_id, part_size, expires_at }` (`phase-03-videos/TD-05`, `phase-03-videos/TD-06`, `phase-03-videos/TD-11`)
- Add `@Post()` to `VideosController` answering `201` with the body shape of the `#### POST /videos` spec (`phase-03-videos/TD-04`)
- Emit `FILE_SIZE_EXCEEDS_LIMIT` (400) and `STORAGE_UNAVAILABLE` (502) through the domain exception filter (Error Catalog; envelope inherited from `phase-02-auth/TD-07`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Size-limit branch, source-key composition, and transactional creation with a mocked storage — a storage failure leaves no orphan `Video` |
| `src/videos/videos.service.integration-spec.ts` | Integration | Against real `db` and storage: the `draft` `Video` and its `UploadSession` are persisted and the multipart upload is open in storage, with `expires_at` recorded |

**Dependencies:** SI-03.2, SI-03.3, SI-03.4

**Acceptance criteria:**

- `POST /videos` with a valid `original_filename` and `size_bytes` returns `201` with `public_id`, `status: "draft"`, `upload_id`, `part_size`, and `expires_at`, and persists a `draft` `Video` with its `UploadSession`
- `POST /videos` with `size_bytes` above 10737418240 returns `400` with `FILE_SIZE_EXCEEDS_LIMIT`
- `POST /videos` without an access token returns `401`
- A failing `CreateMultipartUpload` returns `502` with `STORAGE_UNAVAILABLE` and persists neither a `Video` nor an `UploadSession`
- The returned `public_id` is unique and serves as the video's external identifier on every later route

---

### SI-03.7 — Endpoint GET /videos/:publicId — Owner-Scoped Status Read and Ownership Check

**Description:** Expose the video's state and establish, once, the ownership check that every other endpoint of this phase reuses.

**Route:** GET /videos/:publicId
**Test Specs:** _pending /plan-test-specs_
**Authorization:** Owner

**Technical actions:**

- Implement `VideosService.assertOwnedByUser(publicId, userId)` — resolve the video, resolve the caller's channel, reject a non-owner with `VIDEO_NOT_OWNER` (403) and an unknown `publicId` with `VIDEO_NOT_FOUND` (404) (`phase-03-videos/TD-10`)
- Implement `VideosService.findByPublicId(publicId)` returning the fields of the `#### GET /videos/:publicId` spec — `status`, the processing metadata, `failure_reason`, `processed_at`, and the timestamps (`phase-03-videos/TD-08`, `phase-03-videos/TD-12`)
- Add `@Get(':publicId')` to `VideosController` answering `200` (`phase-03-videos/TD-10`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | `assertOwnedByUser`: the owner passes, a non-owner gets 403 `VIDEO_NOT_OWNER`, an unknown video gets 404 `VIDEO_NOT_FOUND` (repositories mocked) |
| `src/videos/videos.service.integration-spec.ts` | Integration | Reading against the real `db` returns the persisted `status` and metadata, and the ownership check compares against the video's `channel_id` |

**Dependencies:** SI-03.3

**Acceptance criteria:**

- `GET /videos/:publicId` by its owner returns `200` with the `status` and metadata fields of the spec
- `GET /videos/:publicId` by a different authenticated channel returns `403` with `VIDEO_NOT_OWNER`
- `GET /videos/:publicId` with an unknown `publicId` returns `404` with `VIDEO_NOT_FOUND`
- `GET /videos/:publicId` without an access token returns `401`

---

### SI-03.8 — Endpoint GET /videos/:publicId/upload-session — Upload Resumption

**Description:** Return the upload session state — status, part size, deadline, and the parts storage already holds — so a 10GB upload can resume after a reload or a dropped connection.

**Route:** GET /videos/:publicId/upload-session
**Test Specs:** _pending /plan-test-specs_
**Authorization:** Owner

**Technical actions:**

- Implement `VideosService.getUploadSession(publicId, userId)` — run `assertOwnedByUser`, read the `UploadSession`, and query `storageService.listParts(uploadId)` so the returned `parts` report `part_number`, `status` (`uploaded` for the parts storage confirms, `pending` otherwise), and `size_bytes` (`phase-03-videos/TD-05`, `phase-03-videos/TD-04`)
- Add `@Get(':publicId/upload-session')` to `VideosController` answering `200` with the body shape of the spec (`phase-03-videos/TD-05`)
- Map a missing session or an unknown video to `VIDEO_NOT_FOUND` (404) (Error Catalog)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Resumption payload composition — uploaded versus pending parts, and an unknown video mapping to 404 (storage and repositories mocked) |
| `src/videos/videos.service.integration-spec.ts` | Integration | Against real storage: the reported parts reflect what `ListParts` knows, letting a client skip parts it already uploaded |

**Dependencies:** SI-03.4, SI-03.7

**Acceptance criteria:**

- `GET /videos/:publicId/upload-session` by the owner returns `200` with `status`, `part_size`, `expires_at`, and `parts`
- `parts` reports `part_number`, `status`, and `size_bytes` for every part the storage knows about, so the client can compute its resume point
- A call by another channel returns `403` with `VIDEO_NOT_OWNER`

---

### SI-03.9 — Endpoint POST /videos/:publicId/upload-parts — Presigned Part URL Minting

**Description:** Mint presigned `UploadPart` URLs so the client sends bytes straight to storage, recording a reservation for each part the server has handed out.

**Route:** POST /videos/:publicId/upload-parts
**Test Specs:** _pending /plan-test-specs_
**Authorization:** Owner

**Technical actions:**

- Create `src/videos/dto/mint-parts.dto.ts` — `part_numbers` (`@IsArray() @ArrayNotEmpty() @IsInt({ each: true }) @Min(1, { each: true }) @Max(10000, { each: true })`)
- Implement `VideosService.mintPartUrls(publicId, partNumbers, userId)` — run `assertOwnedByUser`; reject a session already `completed` with `UPLOAD_ALREADY_COMPLETED` (409) and one `aborted` or `expired` with `UPLOAD_SESSION_NOT_ACTIVE` (409); upsert the `UploadPart` rows as `pending`; and sign one URL per requested part with the `upload_id` and `part_number` (`phase-03-videos/TD-04`, `phase-03-videos/TD-02`)
- Add `@Post(':publicId/upload-parts')` to `VideosController` answering `200` with `parts[]` (`phase-03-videos/TD-04`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | A terminal session maps to 409, reserved parts land as `pending`, and one URL is emitted per requested part |
| `src/videos/videos.service.integration-spec.ts` | Integration | The presigned URL accepts a real `PUT` of bytes against the Compose storage and the part then appears in `ListParts` |

**Dependencies:** SI-03.2, SI-03.7

**Acceptance criteria:**

- `POST /videos/:publicId/upload-parts` by the owner returns `200` with one presigned URL per requested `part_number`, each carrying its own `expires_at`
- `PUT`ting bytes to the presigned URL stores the part directly in storage without passing through the API
- A call against an `expired` or `aborted` session returns `409` with `UPLOAD_SESSION_NOT_ACTIVE`
- A `part_number` outside 1..10000 returns `400` with `VALIDATION_ERROR`

---

### SI-03.10 — Endpoint POST /videos/:publicId/upload-complete — Finalization and Job Publication

**Description:** Close the multipart upload by verifying the client's part ledger against storage, advance the video to `processing`, and publish the processing job to the queue.

**Route:** POST /videos/:publicId/upload-complete
**Test Specs:** _pending /plan-test-specs_
**Authorization:** Owner

**Technical actions:**

- Create `src/videos/dto/complete-upload.dto.ts` — nested `parts` with `part_number` (`@IsInt() @Min(1) @Max(10000)`) and `etag` (`@IsString() @IsNotEmpty()`), validated with `@ValidateNested({ each: true })` and `@Type(() => CompleteUploadPartDto)`
- Implement `VideosService.completeUpload(publicId, parts, userId)` — run `assertOwnedByUser`; reject a `completed` session with `UPLOAD_ALREADY_COMPLETED` (409) and one `aborted` or `expired` with `UPLOAD_SESSION_NOT_ACTIVE` (409); call `ListParts` and compare it against the received ledger, rejecting divergence with `UPLOAD_PARTS_MISMATCH` (409); run `CompleteMultipartUpload` with the verified etags; write `etag` and `size_bytes` back onto the `UploadPart` rows and close the `UploadSession` (`phase-03-videos/TD-06`)
- Transition the `Video` to `processing` and enqueue the `video-processing` job carrying `{ videoId, publicId, sourceKey, channelId }` (`phase-03-videos/TD-06`, `phase-03-videos/TD-03`, `phase-03-videos/TD-12`)
- Add `@Post(':publicId/upload-complete')` to `VideosController` answering `200` with `{ public_id, status: "processing" }` (`phase-03-videos/TD-06`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Divergent ledger maps to `UPLOAD_PARTS_MISMATCH`, an already-completed session to `UPLOAD_ALREADY_COMPLETED`, and the job is enqueued exactly once (queue mocked) |
| `src/videos/videos.service.integration-spec.ts` | Integration | Against real `db`, storage, and Redis: the multipart is completed, `status = 'processing'`, the session is `completed`, and the job is present on the queue |

**Dependencies:** SI-03.2, SI-03.5, SI-03.7

**Acceptance criteria:**

- `POST /videos/:publicId/upload-complete` with a ledger matching storage returns `200` with `status: "processing"`, completes the multipart upload, and enqueues the processing job
- Repeating the call after success returns `409` with `UPLOAD_ALREADY_COMPLETED`
- A ledger diverging from `ListParts` returns `409` with `UPLOAD_PARTS_MISMATCH` and does not complete the multipart
- An `expired` or `aborted` session returns `409` with `UPLOAD_SESSION_NOT_ACTIVE`
- A call by another channel returns `403` with `VIDEO_NOT_OWNER`

---

### SI-03.11 — Metadata Extraction with ffprobe

**Description:** Extract duration, resolution, and codecs from the source object in the worker, invoking `ffprobe` directly and observing the process instead of hiding its failure behind a wrapper.

**Technical actions:**

- Create `src/videos/processing/source-fetcher.service.ts` — `fetchToTempFile(sourceKey)` reads the object through the storage module's **internal** client, writes it to a temporary file inside the worker container, and returns a cleanup handle the caller must run (the worker shares no volume with the API)
- Create `src/videos/processing/ffprobe.service.ts` — `extractMetadata(path)` invokes `ffprobe` through `spawn` with no wrapper library (`phase-03-videos/TD-08`), reads its JSON output, and returns `{ duration_seconds, width, height, video_codec, audio_codec }`
- Treat a non-zero exit code or unparsable output as a processing failure, propagating the captured `stderr` for the `failure_reason` (`phase-03-videos/TD-08`, `phase-03-videos/TD-12`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/processing/ffprobe.service.spec.ts` | Unit | Parsing of `ffprobe` JSON (a minimal clip, a clip with no audio stream, and invalid output mapping to a failure) |
| `src/videos/processing/ffprobe.service.integration-spec.ts` | Integration | The container's real `ffprobe` extracts duration, resolution, and codecs from a generated clip (`phase-03-videos/TD-14`) |

**Dependencies:** SI-03.2

**Acceptance criteria:**

- `extractMetadata()` on a clip generated during the test returns non-null `duration_seconds`, `width`, `height`, and codecs
- A file that is not valid media makes the call fail, with `ffprobe`'s `stderr` available for the `failure_reason`
- The temporary copy of the source object is removed once extraction ends

---

### SI-03.12 — Thumbnail Generation with ffmpeg

**Description:** Extract a frame from the source video in the worker and store it as the thumbnail object at the key the phase decided.

**Technical actions:**

- Create `src/videos/processing/thumbnail.service.ts` — `generateThumbnail(path)` invokes `ffmpeg` through `spawn` to extract one frame as JPEG (`phase-03-videos/TD-08`)
- Put the JPEG through the storage module's internal client at the key returned by `buildThumbnailKey(channelId, publicId)` and return that `thumbnail_key` (`phase-03-videos/TD-02`, `phase-03-videos/TD-08`)
- Propagate a non-zero `ffmpeg` exit code as a processing failure carrying the captured `stderr` (`phase-03-videos/TD-08`, `phase-03-videos/TD-12`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/processing/thumbnail.service.integration-spec.ts` | Integration | The real `ffmpeg` produces a JPEG and the object appears as `videos/{channelId}/{publicId}/thumbnail.jpg` in the Compose storage (`phase-03-videos/TD-14`) |
| `src/videos/processing/thumbnail.service.spec.ts` | Unit | A non-zero `ffmpeg` exit propagates an error carrying its `stderr` |

**Dependencies:** SI-03.2

**Acceptance criteria:**

- Generating a thumbnail from a real clip stores a JPEG object at `videos/{channelId}/{publicId}/thumbnail.jpg`
- A processed `Video` ends with `thumbnail_key` equal to that stored key
- An `ffmpeg` failure surfaces as a processing failure rather than being swallowed

---

### SI-03.13 — Video Processor: Consumption, Orchestration, and Failure Policy

**Description:** Consume the `video-processing` job in the worker, orchestrate metadata extraction and thumbnail generation, persist the result, and apply the phase's failure policy — automatic retries with a terminal failure state.

**Technical actions:**

- Create `src/videos/processing/video.processor.ts` — a `VideoProcessor` class decorated `@Processor('video-processing')` consuming the job payload `{ videoId, publicId, sourceKey, channelId }` (`@nestjs/bullmq` and `bullmq`, `phase-03-videos/TD-03`, `phase-03-videos/TD-07`)
- Orchestrate the work: fetch the source object through `SourceFetcherService`, call `FfprobeService.extractMetadata()` and `ThumbnailService.generateThumbnail()`, persist `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec`, and `thumbnail_key`, and transition the video `processing` → `ready` stamping `processed_at` (`phase-03-videos/TD-08`, `phase-03-videos/TD-12`)
- Guarantee re-entrancy: a repeated delivery for a video already `ready` is a no-op, and BullMQ's 30-second stalled-job recovery resumes a job whose worker died mid-transcode (`phase-03-videos/TD-03`, `phase-03-videos/TD-12`)
- On the final attempt of `attempts: 3` with exponential backoff (configured in SI-03.5), transition the video to `failed` and record the observed error in `failure_reason` (`phase-03-videos/TD-03`, `phase-03-videos/TD-12`)
- Register `VideoProcessor` in the restricted worker module graph (`phase-03-videos/TD-07`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/processing/video.processor.spec.ts` | Unit | Orchestration with mocked services: call order, metadata persistence, `processing` → `ready`, the final attempt mapping to `failed` with `failure_reason`, and re-entrancy over a `ready` video |
| `src/videos/processing/video.processor.integration-spec.ts` | Integration | Against real queue, storage, and `db`: a published job completes and the video ends `ready` with its metadata (`phase-03-videos/TD-14`) |

**Dependencies:** SI-03.5, SI-03.11, SI-03.12

**Acceptance criteria:**

- Consuming a `video-processing` job for a real clip leaves the `Video` in `ready` with `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec`, and `thumbnail_key` filled in
- Reprocessing a job for an already `ready` video changes neither the state nor the objects in storage
- Once the 3 attempts with exponential backoff are exhausted, the `Video` is `failed` with a populated `failure_reason`
- A worker killed mid-processing has its job resumed after the 30-second stalled-job window

---

### SI-03.14 — Stale-Upload Sweeper and Job Scheduler

**Description:** Reconcile uploads that were abandoned or crashed — abort their multipart uploads, expire their sessions, and fail the abandoned draft — on a repeatable schedule rather than whenever a client happens to come back.

**Technical actions:**

- Create `src/videos/processing/upload-sweeper.processor.ts` — an `UploadSweeper` class decorated `@Processor('video-processing')` handling the scheduled `stale-upload-sweep` job (`phase-03-videos/TD-13`, `phase-03-videos/TD-07`)
- Reconcile every `UploadSession` with `status = 'uploading'` whose `expires_at` has passed — issue `AbortMultipartUpload` in storage, mark the session `expired`, and transition the abandoned draft `Video` to `failed` (`phase-03-videos/TD-12`, `phase-03-videos/TD-13`)
- Register the repeatable scheduler with `queue.upsertJobScheduler('stale-upload-sweep', ...)` so the sweep is multi-instance safe without a lock (`phase-03-videos/TD-13`)
- Register `UploadSweeper` in the restricted worker module graph (`phase-03-videos/TD-07`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/processing/upload-sweeper.processor.spec.ts` | Unit | Selection by `status` and `expires_at`, the abort call, and the transitions (repositories and storage mocked) |
| `src/videos/processing/upload-sweeper.processor.integration-spec.ts` | Integration | Against real `db`, queue, and storage: an expired session is aborted, its multipart no longer appears in `ListParts`, and the draft ends `failed` |

**Dependencies:** SI-03.4, SI-03.5

**Acceptance criteria:**

- An `UploadSession` whose `expires_at` has passed is aborted in storage and marked `expired` on the sweep's next run
- The corresponding draft `Video` ends in `failed`
- The `stale-upload-sweep` scheduler is registered on `video-processing` and fires repeatedly without a lock, including with multiple worker instances
- A completed upload is never touched by the sweep — no storage object already written by the worker is removed

---

### SI-03.15 — Worker Entrypoint and ffmpeg-Bearing Worker Image

**Description:** Give the worker its own process and its own image — a dedicated entrypoint over a restricted module graph, running in a container that carries the FFmpeg suite the processing steps invoke.

**Technical actions:**

- Create `src/worker/main.ts` — a dedicated entrypoint bootstrapping a **restricted** NestJS context (config, database, storage, queue, and processors; no HTTP controllers), sharing entities, repositories, and the processor classes with the API (`phase-03-videos/TD-07`)
- Add a worker target/stage to `nestjs-project/Dockerfile.dev` that installs `ffmpeg` (which provides `ffprobe`) through `apt`, so the binaries come from the base image rather than a download at install time (`phase-03-videos/TD-08`)
- Point the `video-worker` service of `compose.yaml` (added in SI-03.1) at that target, with no exposed port and the same `.env` (service-name hosts) (`phase-03-videos/TD-07`)

**Tests:** _(empty — Infra: entrypoint and image; behavior covered by the SI-03.17 integration suite)_

**Dependencies:** SI-03.13, SI-03.14

**Acceptance criteria:**

- `docker compose up -d` starts `video-worker`, and `docker compose exec video-worker ffmpeg -version` succeeds
- The worker exposes no HTTP port and registers no HTTP controllers
- A job published by the API is consumed by the worker and its effect is observable in `db`

---

### SI-03.16 — Endpoint GET /videos/:publicId/playback-url — Presigned Delivery

**Description:** Mint, on demand and only for the owner, a presigned read URL that serves both ranged streaming and download — one operation behind both requirements.

**Route:** GET /videos/:publicId/playback-url
**Test Specs:** _pending /plan-test-specs_
**Authorization:** Owner

**Technical actions:**

- Implement `VideosService.mintPlaybackUrl(publicId, disposition, userId)` — run `assertOwnedByUser`; reject `draft` or `processing` with `VIDEO_NOT_READY` (409) and `failed` with `VIDEO_PROCESSING_FAILED` (409); confirm the object with `HeadObject`; and sign the read URL with the requested disposition through the signing client (`phase-03-videos/TD-09`, `phase-03-videos/TD-10`)
- Add `@Get(':publicId/playback-url')` to `VideosController` answering `200` with `{ url, expires_at }` and validating `disposition` (`inline` by default, `attachment` for download) (`phase-03-videos/TD-09`)
- Map a source object missing from storage to `STORAGE_UNAVAILABLE` (502) (Error Catalog, `phase-03-videos/TD-02`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | The status branch — `ready` signs, `draft` and `processing` map to 409 `VIDEO_NOT_READY`, `failed` maps to 409 `VIDEO_PROCESSING_FAILED` — and the default `disposition` of `inline` |
| `src/videos/videos.service.integration-spec.ts` | Integration | Against real storage: the emitted URL serves `Range` requests (streaming) and `disposition=attachment` answers with a download `Content-Disposition` |

**Dependencies:** SI-03.2, SI-03.7

**Acceptance criteria:**

- `GET /videos/:publicId/playback-url` for a `ready` video returns `200` with `url` and `expires_at`, and that URL answers `Range` requests with `206`
- `disposition=attachment` produces a URL whose response carries a download `Content-Disposition`
- A video in `draft` or `processing` returns `409` with `VIDEO_NOT_READY`
- A `failed` video returns `409` with `VIDEO_PROCESSING_FAILED`
- A call by another channel returns `403` with `VIDEO_NOT_OWNER`

---

### SI-03.17 — Integration Tests for the Asynchronous Pipeline under Compose

**Description:** Prove the phase's acceptance criteria against the real infrastructure — queue, worker, storage, and FFmpeg — through a small number of high-value cases instead of broad but shallow coverage.

**Technical actions:**

- Author `src/videos/videos.pipeline.integration-spec.ts` — the asynchronous flow against real `db`, storage, Redis, and the worker: create the draft and its upload session, record the parts, complete the upload, let the real worker consume the job, then assert the video is `ready` with its metadata and that the thumbnail object exists in storage. Generate the source clip with `ffmpeg` so the metadata and thumbnail requirements are genuinely exercised (`phase-03-videos/TD-14`)
- Author `src/videos/processing/upload-sweeper.pipeline.integration-spec.ts` — an abandoned draft: an `UploadSession` past its `expires_at` is aborted by the sweep, its multipart is absent from `ListParts`, and the video ends `failed` (`phase-03-videos/TD-14`, `phase-03-videos/TD-13`)
- Await job completion deterministically with `queueEvents.waitUntilReady()` plus `job.waitUntilFinished(queueEvents, ttl)` rather than fixed sleeps (`phase-03-videos/TD-03`, `phase-03-videos/TD-14`)

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.pipeline.integration-spec.ts` | Integration | The full async flow under Compose with real FFmpeg — draft, parts, completion, worker consumption — leaving the video `ready` with metadata and a thumbnail object in storage |
| `src/videos/processing/upload-sweeper.pipeline.integration-spec.ts` | Integration | An abandoned upload is aborted and its draft fails, leaving no multipart behind in storage |

**Dependencies:** SI-03.13, SI-03.14, SI-03.15

**Acceptance criteria:**

- The pipeline integration spec drives a real upload of a generated clip all the way to a `ready` video with a thumbnail object present in storage
- The sweep integration spec aborts a past-deadline session and leaves its draft `failed` with no multipart remaining
- Both specs pass against the Compose stack when run in the project's serial integration mode

---

## Technical Specifications

### Data Model

#### Video

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | |
| public_id | varchar | unique, not null | Externally visible identifier — `crypto` random bytes encoded as `base64url` (`phase-03-videos/TD-11`) |
| channel_id | uuid | FK → channels.id, not null | Owning channel; the scope of every authorization check (`phase-03-videos/TD-10`) |
| original_filename | varchar(255) | not null | Captured when the upload starts; its extension is preserved in the source key |
| source_key | varchar(512) | not null | Storage key of the source object — see `#### Object Storage Layout` (`phase-03-videos/TD-02`) |
| thumbnail_key | varchar(512) | nullable | Written by the processor (`phase-03-videos/TD-08`) |
| status | enum | not null, default `'draft'` | Values: `'draft'`, `'processing'`, `'ready'`, `'failed'` (`phase-03-videos/TD-12`) |
| size_bytes | bigint | nullable | Declared when the upload starts; reconciled against storage at completion (`phase-03-videos/TD-06`) |
| duration_seconds | numeric | nullable | Extracted by `ffprobe` (`phase-03-videos/TD-08`) |
| width | integer | nullable | Extracted by `ffprobe` (`phase-03-videos/TD-08`) |
| height | integer | nullable | Extracted by `ffprobe` (`phase-03-videos/TD-08`) |
| video_codec | varchar | nullable | Extracted by `ffprobe` (`phase-03-videos/TD-08`) |
| audio_codec | varchar | nullable | Extracted by `ffprobe` (`phase-03-videos/TD-08`) |
| failure_reason | varchar | nullable | Set on the `'failed'` transition (`phase-03-videos/TD-12`) |
| processed_at | timestamp | nullable | Set when `status` reaches `'ready'` (`phase-03-videos/TD-12`) |
| created_at | timestamp | not null, auto-generated | `@CreateDateColumn` |
| updated_at | timestamp | not null, auto-generated | `@UpdateDateColumn` |

**Relations:** Video → Channel (many-to-one); Video → UploadSession (one-to-one)
**Indexes:** `(public_id)` — unique; `(channel_id)` — FK; `(status, created_at)` — composite, drives the stale-draft sweep (`phase-03-videos/TD-13`)

#### UploadSession

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | |
| video_id | uuid | FK → videos.id, unique, not null | Owning side of the one-to-one |
| upload_id | varchar | not null | S3 multipart `UploadId` returned by `CreateMultipartUpload` (`phase-03-videos/TD-04`) |
| object_key | varchar(512) | not null | Target source key of the multipart upload |
| part_size | bigint | not null | Part size advertised to the client; every part except the last must use it (`phase-03-videos/TD-04`) |
| status | enum | not null, default `'uploading'` | Values: `'uploading'`, `'completed'`, `'aborted'`, `'expired'` (`phase-03-videos/TD-05`, `phase-03-videos/TD-13`) |
| expires_at | timestamp | not null | Deadline the sweeper uses to reconcile abandoned uploads (`phase-03-videos/TD-13`) |
| created_at | timestamp | not null, auto-generated | |
| updated_at | timestamp | not null, auto-generated | |

**Relations:** UploadSession → Video (one-to-one, owning side via `video_id`); UploadSession → UploadPart (one-to-many)
**Indexes:** `(video_id)` — unique; `(status, expires_at)` — composite, drives the sweep (`phase-03-videos/TD-13`)

#### UploadPart

| Column | Type | Constraints | Notes |
|--------|------|-------------|-------|
| id | uuid | PK, generated | |
| upload_session_id | uuid | FK → upload_sessions.id, not null | |
| part_number | integer | not null | 1-based; matches the S3 `PartNumber` |
| status | enum | not null, default `'pending'` | Values: `'pending'`, `'uploaded'` |
| etag | varchar | nullable | Recorded from storage `ListParts` at completion, then reused in `CompleteMultipartUpload` (`phase-03-videos/TD-06`) |
| size_bytes | bigint | nullable | Recorded from storage `ListParts` at completion (`phase-03-videos/TD-06`) |
| created_at | timestamp | not null, auto-generated | |
| updated_at | timestamp | not null, auto-generated | |

**Relations:** UploadPart → UploadSession (many-to-one)
**Indexes:** `(upload_session_id, part_number)` — unique

#### Object Storage Layout

| Key pattern | Object | Contents | Notes |
|-------------|--------|----------|-------|
| `videos/{channelId}/{publicId}/source.{ext}` | source | The uploaded video file | Multipart upload target; `{channelId}` and `{publicId}` are the Video's `channel_id` and `public_id`; `{ext}` comes from `original_filename` (`phase-03-videos/TD-02`, `phase-03-videos/TD-04`) |
| `videos/{channelId}/{publicId}/thumbnail.jpg` | thumbnail | JPEG frame generated by the processor | Written by the worker (`phase-03-videos/TD-02`, `phase-03-videos/TD-08`) |

A single bucket (`S3_BUCKET`) with prefix-namespaced keys (`phase-03-videos/TD-02`). The storage module exposes two configured `@aws-sdk/client-s3` clients sharing credentials and `forcePathStyle: true`:

- an **internal** client bound to `S3_ENDPOINT_INTERNAL`, used for every object operation — `CreateMultipartUpload`, `ListParts`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `HeadObject`, and `PutObject` of the thumbnail;
- a **signing** client bound to `S3_ENDPOINT_PUBLIC`, used only by `@aws-sdk/s3-request-presigner`.

Remaining env keys: `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`, `S3_FORCE_PATH_STYLE`. The bucket carries an `AbortIncompleteMultipartUpload` lifecycle rule so orphaned parts are reclaimed without waiting for the sweep (`phase-03-videos/TD-02`).

### API Contracts

#### POST /videos (SI-03.6)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- original_filename: string, required — non-empty, max 255 characters
- size_bytes: number, required — integer, > 0, max 10737418240 (10 GB)
- mime_type: string, optional

**Response 201:**
- public_id: string — the externally visible identifier of the draft video
- status: string — always `"draft"` on creation
- upload_id: string — the S3 multipart `UploadId`
- part_size: number — the part size in bytes every part except the last must use
- expires_at: string (ISO-8601) — the session deadline used by the sweeper

**Error responses:**
- 401: when the access token is missing or invalid
- 400 FILE_SIZE_EXCEEDS_LIMIT: when `size_bytes` exceeds 10737418240
- 400 validation error: when the request body fails schema validation
- 502 STORAGE_UNAVAILABLE: when `CreateMultipartUpload` fails

---

#### GET /videos/:publicId (SI-03.7)

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- public_id: string
- status: string — `"draft" | "processing" | "ready" | "failed"`
- original_filename: string
- size_bytes: number | null
- duration_seconds: number | null
- width: number | null
- height: number | null
- video_codec: string | null
- audio_codec: string | null
- failure_reason: string | null
- processed_at: string (ISO-8601) | null
- created_at: string (ISO-8601)
- updated_at: string (ISO-8601)

**Error responses:**
- 401: when the access token is missing or invalid
- 403 VIDEO_NOT_OWNER: when the video belongs to another channel
- 404 VIDEO_NOT_FOUND: when no video matches `publicId`

---

#### GET /videos/:publicId/upload-session (SI-03.8)

**Request headers:**
- Authorization: Bearer <access_token>

**Response 200:**
- status: string — `"uploading" | "completed" | "aborted" | "expired"`
- part_size: number
- expires_at: string (ISO-8601)
- parts: array of objects
  - part_number: number
  - status: string — `"pending" | "uploaded"`
  - size_bytes: number | null

**Error responses:**
- 401: when the access token is missing or invalid
- 403 VIDEO_NOT_OWNER: when the video belongs to another channel
- 404 VIDEO_NOT_FOUND: when no video matches `publicId`

---

#### POST /videos/:publicId/upload-parts (SI-03.9)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- part_numbers: array of numbers, required — non-empty, each integer in 1..10000

**Response 200:**
- parts: array of objects
  - part_number: number
  - url: string — a presigned `UploadPart` URL pointing at the public storage endpoint; the client `PUT`s the raw bytes to it directly
  - expires_at: string (ISO-8601) — the presigned URL's own expiry

**Error responses:**
- 401: when the access token is missing or invalid
- 403 VIDEO_NOT_OWNER: when the video belongs to another channel
- 404 VIDEO_NOT_FOUND: when no video matches `publicId`
- 409 UPLOAD_SESSION_NOT_ACTIVE: when the session status is `"aborted"` or `"expired"`
- 400 validation error: when the request body fails schema validation
- 502 STORAGE_UNAVAILABLE: when presigned URL minting or object verification fails

---

#### POST /videos/:publicId/upload-complete (SI-03.10)

**Request headers:**
- Authorization: Bearer <access_token>
- Content-Type: application/json

**Request body:**
- parts: array of objects, required — the client's part ledger
  - part_number: number — integer in 1..10000
  - etag: string — non-empty

**Response 200:**
- public_id: string
- status: string — always `"processing"` on success

**Error responses:**
- 401: when the access token is missing or invalid
- 403 VIDEO_NOT_OWNER: when the video belongs to another channel
- 404 VIDEO_NOT_FOUND: when no video matches `publicId`
- 409 UPLOAD_ALREADY_COMPLETED: when the session status is already `"completed"`
- 409 UPLOAD_SESSION_NOT_ACTIVE: when the session status is `"aborted"` or `"expired"`
- 409 UPLOAD_PARTS_MISMATCH: when the reported `parts` ledger disagrees with the object storage `ListParts` result
- 400 validation error: when the request body fails schema validation
- 502 STORAGE_UNAVAILABLE: when `ListParts` or `CompleteMultipartUpload` fails

---

#### GET /videos/:publicId/playback-url (SI-03.16)

**Request headers:**
- Authorization: Bearer <access_token>

**Request query parameters:**
- disposition: string, optional — `inline` (default, streaming) or `attachment` (download)

**Response 200:**
- url: string — a presigned `GetObject` URL pointing at the public storage endpoint; the storage API answers byte-range requests natively, so the same operation serves seeking and full download
- expires_at: string (ISO-8601) — the presigned URL's own expiry

**Error responses:**
- 401: when the access token is missing or invalid
- 403 VIDEO_NOT_OWNER: when the video belongs to another channel
- 404 VIDEO_NOT_FOUND: when no video matches `publicId`
- 409 VIDEO_NOT_READY: when the video status is `"draft"` or `"processing"`
- 409 VIDEO_PROCESSING_FAILED: when the video status is `"failed"`
- 502 STORAGE_UNAVAILABLE: when the source object is absent from storage
- 400 validation error: when the query parameters fail schema validation

---

#### Validation Rules — Upload Sessions and Playback

| Field | Rule | Error message |
|-------|------|---------------|
| original_filename | Not empty, max 255 characters | original_filename must be shorter than or equal to 255 characters |
| size_bytes | Integer greater than 0 and not greater than 10737418240 | size_bytes must not be greater than 10737418240 |
| part_numbers | Non-empty array; each item an integer between 1 and 10000 | each part_number must not be greater than 10000 |
| parts[].part_number | Integer between 1 and 10000 | each part_number must not be greater than 10000 |
| parts[].etag | Not empty | etag should not be empty |
| disposition | One of `inline`, `attachment` | disposition must be one of the following values: inline, attachment |

### Authorization Matrix

| Endpoint | Anonymous | Authenticated | Owner | Notes |
|----------|-----------|---------------|-------|-------|
| POST /videos | ✗ | ✓ | ✓ | The authenticated channel becomes the owner of the created draft video |
| GET /videos/:publicId | ✗ | ✗ | ✓ | Owner-scoped in Fase 03 (`phase-03-videos/TD-10`) |
| GET /videos/:publicId/upload-session | ✗ | ✗ | ✓ | Owner-scoped in Fase 03 (`phase-03-videos/TD-10`) |
| POST /videos/:publicId/upload-parts | ✗ | ✗ | ✓ | Owner-scoped in Fase 03 (`phase-03-videos/TD-10`) |
| POST /videos/:publicId/upload-complete | ✗ | ✗ | ✓ | Owner-scoped in Fase 03 (`phase-03-videos/TD-10`) |
| GET /videos/:publicId/playback-url | ✗ | ✗ | ✓ | Owner-scoped in Fase 03 (`phase-03-videos/TD-10`); Fase 04 revisits the policy for anonymous playback of published videos |

### Error Catalog

**Error response format:** inherited from `phase-02-auth/TD-07` — `{ statusCode, error, message }`, with the domain code carried in the `error` field. Not redefined here; every endpoint above uses it unchanged.

| Code | HTTP | Message | Trigger |
|------|------|---------|---------|
| VALIDATION_ERROR | 400 | Validation failed | Any request body or query string that fails schema validation (inherited convention) |
| FILE_SIZE_EXCEEDS_LIMIT | 400 | Declared file size exceeds the 10 GB limit | POST /videos with `size_bytes` greater than 10737418240 |
| VIDEO_NOT_OWNER | 403 | Video belongs to another channel | Any owner-scoped endpoint where the video's `channel_id` is not the calling channel (`phase-03-videos/TD-10`) |
| VIDEO_NOT_FOUND | 404 | Video not found | Any `/videos/:publicId` endpoint whose `publicId` matches no video |
| VIDEO_NOT_READY | 409 | Video is not ready for playback | GET /videos/:publicId/playback-url while `status` is `'draft'` or `'processing'` (`phase-03-videos/TD-12`) |
| VIDEO_PROCESSING_FAILED | 409 | Video processing failed | GET /videos/:publicId/playback-url while `status` is `'failed'` (`phase-03-videos/TD-12`) |
| UPLOAD_ALREADY_COMPLETED | 409 | Upload already completed | POST /videos/:publicId/upload-complete on a session whose `status` is already `'completed'` (`phase-03-videos/TD-06`) |
| UPLOAD_SESSION_NOT_ACTIVE | 409 | Upload session is no longer active | Minting parts or completing an upload whose session `status` is `'aborted'` or `'expired'` (`phase-03-videos/TD-05`, `phase-03-videos/TD-13`) |
| UPLOAD_PARTS_MISMATCH | 409 | Reported parts do not match object storage | POST /videos/:publicId/upload-complete when the reported `parts` ledger disagrees with the `ListParts` result (`phase-03-videos/TD-06`) |
| STORAGE_UNAVAILABLE | 502 | Object storage is unavailable | Any storage operation fails — `CreateMultipartUpload`, `ListParts`, `CompleteMultipartUpload`, `AbortMultipartUpload`, `HeadObject`, or a presign-time object check (`phase-03-videos/TD-02`) |

### Events/Messages

#### video-processing

**Queue:** `video-processing` (`phase-03-videos/TD-03`)

**Payload:**

```json
{ "videoId": "uuid", "publicId": "string", "sourceKey": "string", "channelId": "uuid" }
```

**Producer:** `VideosModule` (nestjs-api) (per `phase-03-videos/TD-06`)
**Consumer:** `VideoProcessor` (video-worker — dedicated entrypoint over a restricted module graph) (per `phase-03-videos/TD-07`)
**Trigger:** enqueued by the upload completion callback once the multipart upload is finalized and the object verified in storage (`phase-03-videos/TD-06`)
**Delivery semantics:** at-least-once — the processor must be re-entrant with respect to the video status transition (`phase-03-videos/TD-03`, `phase-03-videos/TD-12`)
**Job options:** `attempts: 3` with exponential backoff; stalled-job recovery after 30 seconds (`phase-03-videos/TD-03`, `phase-03-videos/TD-12`)

---

#### stale-upload-sweep

**Queue:** `video-processing` (`phase-03-videos/TD-13`)

**Payload:**

```json
{}
```

**Producer:** the job scheduler registered by `VideosModule` — `queue.upsertJobScheduler('stale-upload-sweep', …)` (per `phase-03-videos/TD-13`)
**Consumer:** `UploadSweeper` (video-worker — dedicated entrypoint over a restricted module graph) (per `phase-03-videos/TD-07`, `phase-03-videos/TD-13`)
**Trigger:** repeatable schedule; reconciles multipart uploads whose `UploadSession.expires_at` has passed, issuing `AbortMultipartUpload` and the `'failed'` transition on the abandoned draft video (`phase-03-videos/TD-12`, `phase-03-videos/TD-13`)
**Delivery semantics:** at-least-once, multi-instance safe without a lock (`phase-03-videos/TD-13`)

### Frontend Runtime

#### phase-03-videos/TD-04 — Large-File Upload Protocol (10 GB)

**Pattern:** **Option A (presigned multipart direct-to-storage)** — it is the only option that satisfies the 10 GB requirement and the "sem impacto na performance" requirement with the same mechanism. The client-side complexity of Option A is real but is the frontend's share of a `Cross-layer` contract that has to be written down once anyway.

**Setup:** the locked client consumption sequence — video bytes never transit the API.

```ts
// next-frontend/<target pending — the first video-upload UI lands in a later phase>
// POST /videos                        → { public_id, upload_id, part_size, expires_at }
// POST /videos/:publicId/upload-parts → presigned PUT urls, one per part_number
// PUT <presigned url>                 → bytes go straight to storage, parts may run in parallel
// POST /videos/:publicId/upload-complete → { public_id, status: "processing" }
```

**Aplicação:**

- **Adopts the pattern:** every future component that uploads a video file, served from the endpoints above.
- **Excludes / boundaries:** nothing in this phase — `nestjs-project/` is the only subproject in scope, and this phase ships no frontend surface.

**Migração:** _No existing files require refactor — this phase adds no frontend surface; the constraint is inherited by the phase that lands the video-upload UI._

**Verificação:**

- **Unit:** n/a — no frontend artifact is produced in this phase.
- **Integration / E2E:** n/a — the wire contract is verified backend-side by the upload-session E2E suite (§ Step Implementations, upload SIs).
- **Regression guards:** none.

---

#### phase-03-videos/TD-06 — Upload Completion Trigger

**Pattern:** **Option A (explicit client completion callback) as the primary trigger, with Option C's sweeper present as a safety net (see TD-13)** — Option A gives a single synchronous, authorization-checked, testable point where the object is finalized, the status advances, and the job is published. Option B's advantage — not trusting the client — is worth less than it appears, because the API must verify against storage at completion regardless.

**Setup:** the client must call the callback; the API verifies against storage instead of trusting the reported ledger.

```ts
// next-frontend/<target pending — the first video-upload UI lands in a later phase>
// POST /videos/:publicId/upload-complete  { parts: [{ part_number, etag }] }
// The response status is "processing"; the client polls GET /videos/:publicId
// until status is "ready" or "failed" (there is no push channel in this phase).
```

**Aplicação:**

- **Adopts the pattern:** every future component that finishes an upload, served from `POST /videos/:publicId/upload-complete`.
- **Excludes / boundaries:** nothing in this phase — no frontend surface is produced here.

**Migração:** _No existing files require refactor — this phase adds no frontend surface; the constraint is inherited by the phase that lands the video-upload UI._

**Verificação:**

- **Unit:** n/a — no frontend artifact is produced in this phase.
- **Integration / E2E:** n/a — the completion contract is verified backend-side by the upload-session E2E suite (§ Step Implementations, upload SIs).
- **Regression guards:** none.

---

#### phase-03-videos/TD-09 — Streaming & Download Delivery

**Pattern:** **Option A (presigned GET URLs minted on demand)** — it delegates the hard part (correct byte-range semantics for seeking) to the component that already implements it, keeps the API out of the byte path, and unifies streaming and download behind one operation. Option C's simplicity is not worth losing revocation, which Fase 04's visibility rules require.

**Setup:** always obtain the delivery URL from the API; never embed a raw storage URL.

```ts
// next-frontend/<target pending — the first video-playback UI lands in a later phase>
// GET /videos/:publicId/playback-url                     → { url, expires_at }  // streaming (Range)
// GET /videos/:publicId/playback-url?disposition=attachment                    // download
// The returned `url` is short-lived: re-mint it on expiry, and never persist it
// as the video's address — the API URL is the stable one.
```

**Aplicação:**

- **Adopts the pattern:** every future component that renders or downloads a video, served from `GET /videos/:publicId/playback-url`.
- **Excludes / boundaries:** nothing in this phase — no frontend surface is produced here.

**Migração:** _No existing files require refactor — this phase adds no frontend surface; the constraint is inherited by the phase that lands the playback UI._

**Verificação:**

- **Unit:** n/a — no frontend artifact is produced in this phase.
- **Integration / E2E:** n/a — the delivery contract is verified backend-side by the playback E2E suite (§ Step Implementations, playback SI).
- **Regression guards:** none.

---

#### phase-03-videos/TD-10 — Playback & Download Authorization Policy

**Pattern:** **Option A (owner-scoped in Fase 03)** — it is the smallest policy that is correct for the domain as it exists: with no publish flow in this phase, there is no published video to expose, so opening playback would grant access that no requirement asks for yet. It also avoids this document deciding Fase 04's scope, which the pipeline assigns to that phase. The acceptance criterion "streaming funcionando" is satisfied by an owner-scoped ranged fetch.

**Setup:** every video call carries the session's access token, and an ownership refusal is terminal for the UI.

```ts
// next-frontend/<target pending — the first video UI lands in a later phase>
// Every /videos/* call sends Authorization: Bearer <access_token>.
// 403 VIDEO_NOT_OWNER is a terminal UI state — no retry, no fallback URL.
// Fase 04 re-opens the policy for anonymous playback of published videos.
```

**Aplicação:**

- **Adopts the pattern:** every future component that reads or plays a video, across all `/videos/*` endpoints.
- **Excludes / boundaries:** nothing in this phase — no frontend surface is produced here.

**Migração:** _No existing files require refactor — this phase adds no frontend surface; the constraint is inherited by the phase that lands the playback UI._

**Verificação:**

- **Unit:** n/a — no frontend artifact is produced in this phase.
- **Integration / E2E:** n/a — the policy is verified backend-side by the authorization cases in the playback E2E suite (§ Step Implementations, playback SI).
- **Regression guards:** none.

---

## Dependency Map

```
SI-03.1 (no deps)
├── SI-03.2
└── SI-03.5

SI-03.3 (no deps)
├── SI-03.4
└── SI-03.7

SI-03.2
├── SI-03.11
├── SI-03.12
└── SI-03.16 (with SI-03.7)

SI-03.2 + SI-03.3 + SI-03.4
└── SI-03.6

SI-03.4 + SI-03.7
└── SI-03.8

SI-03.2 + SI-03.7
└── SI-03.9

SI-03.2 + SI-03.5 + SI-03.7
└── SI-03.10

SI-03.4 + SI-03.5
└── SI-03.14

SI-03.5 + SI-03.11 + SI-03.12
└── SI-03.13

SI-03.13 + SI-03.14
└── SI-03.15

SI-03.13 + SI-03.14 + SI-03.15
└── SI-03.17
```

Linearized implementation order: SI-03.1 → SI-03.2, SI-03.5 (parallel) → SI-03.3 → SI-03.4, SI-03.7 (parallel) → SI-03.6, SI-03.11, SI-03.12 (parallel) → SI-03.8, SI-03.9, SI-03.13, SI-03.14, SI-03.16 (parallel) → SI-03.10 → SI-03.15 → SI-03.17

Two independent roots (SI-03.1 infrastructure and SI-03.3 data model) can be worked in parallel; the endpoint SIs of the upload path converge on SI-03.6 and SI-03.10, and the processing chain (SI-03.11 → SI-03.13 → SI-03.15) can be built while the playback endpoint (SI-03.16) lands. SI-03.17 closes the phase once the real queue, worker, and storage are all in place.

---

## Deliverables

- [ ] SI-03.1 — Infra: Compose Services for Storage, Queue, and Worker
- [ ] SI-03.2 — Storage Module: Dual S3 Clients, Bucket Bootstrap, and Presigning Helpers
- [ ] SI-03.3 — Video Entity, Public Identifier Generation, and Migration
- [ ] SI-03.4 — UploadSession and UploadPart Entities and Migration
- [ ] SI-03.5 — Queue Registration and QueueEvents Wiring
- [ ] SI-03.6 — Endpoint POST /videos — Draft Pre-Registration and Multipart Initiation
- [ ] SI-03.7 — Endpoint GET /videos/:publicId — Owner-Scoped Status Read and Ownership Check
- [ ] SI-03.8 — Endpoint GET /videos/:publicId/upload-session — Upload Resumption
- [ ] SI-03.9 — Endpoint POST /videos/:publicId/upload-parts — Presigned Part URL Minting
- [ ] SI-03.10 — Endpoint POST /videos/:publicId/upload-complete — Finalization and Job Publication
- [ ] SI-03.11 — Metadata Extraction with ffprobe
- [ ] SI-03.12 — Thumbnail Generation with ffmpeg
- [ ] SI-03.13 — Video Processor: Consumption, Orchestration, and Failure Policy
- [ ] SI-03.14 — Stale-Upload Sweeper and Job Scheduler
- [ ] SI-03.15 — Worker Entrypoint and ffmpeg-Bearing Worker Image
- [ ] SI-03.16 — Endpoint GET /videos/:publicId/playback-url — Presigned Delivery
- [ ] SI-03.17 — Integration Tests for the Asynchronous Pipeline under Compose

**Full test suites:**

- [ ] Docker Compose stack healthy — `docker compose ps` reports every service running
- [ ] Backend tests pass (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type check passes (`docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`docker compose exec nestjs-api npm run lint`)
- [ ] Build succeeds (`docker compose exec nestjs-api npm run build`)
