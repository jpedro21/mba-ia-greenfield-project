---
scope_type: phase
related_phases: [3]
status: pending
date: 2026-12-13
scope_description: "Backend foundation for the video upload pipeline: which S3-compatible image provides object storage, storage endpoint/key layout, queue technology, direct-to-storage upload protocol for files up to 10GB, resumable upload session state, upload completion trigger, worker process topology, FFmpeg provisioning and invocation, streaming/download delivery, playback authorization policy, unique public video identifier, status lifecycle and failure policy, stale-upload sweeper scheduling, and the testing strategy for the asynchronous pipeline."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — the whole phase lives here: the new `VideosModule`, the video entity + migration, the `storage`/`redis`/`video-worker` services in `compose.yaml`, the object-storage service, the BullMQ queue and processor, the FFmpeg worker entrypoint, and the unit/integration/e2e tests that exercise them against the real Compose infrastructure.
- `next-frontend/` — **deferred; no open decision in this document.** The phase is backend-only by definition ("Este é um desafio de backend… a interface de vídeo não faz parte do escopo desta fase"). The frontend exists for Fases 01–02 but implements no video UI here. The four `Cross-layer` TDs (upload protocol, completion trigger, playback delivery, playback authorization) nonetheless fix the HTTP contract that Fases 04–05 will consume, so they are decided once, here, rather than re-litigated later.

> ## Verification note (2026-12-13)
>
> This document was rewritten from scratch against the live documentation and the live environment. Every version, limit, and API name below was checked rather than recalled. Method per claim:
>
> | Fact class | Verification method |
> |---|---|
> | Library versions, peer ranges, `engines` | `npm view <pkg> version peerDependencies engines` (2026-12-13) |
> | Library APIs, limits, semantics | **`context7` MCP** (`/taskforcesh/bullmq`, `/nestjs/bull`, `/websites/bullmq_io`, `/aws/aws-sdk-js-v3`, `/ai/nanoid`) |
> | Container images | `docker manifest inspect` + the Docker Hub v2 API + `quay.io` API |
> | S3 limits and presign expiry | AWS S3 official docs (via web search) |
>
> Two environment facts drive several decisions and were confirmed empirically:
>
> 1. **`minio/minio` is gone from Docker Hub.** `docker manifest inspect minio/minio:latest` → `denied: requested access to the resource is denied`; the Docker Hub API → `object not found`. `minio/mc` is likewise gone. This is a **different failure signature** from the rate-limit error returned for images that do exist — `postgres:17` and `redis:7-alpine` both return `toomanyrequests` and are present in the registry — so the removal is real and not a probe artifact. The task brief's "você roda MinIO localmente em Docker" is still true *in behaviour*, but the image name is not. This does **not** reopen the storage-technology choice (the project fixes S3-compatible storage); it fixes which image provides it. See **TD-01**.
> 2. **`context7` is configured** in this workspace (`.mcp.json` declares `postgres` + `context7`). The previous revision of this document was written without it and flagged versions as unverified; those versions have now been confirmed, and one of them changed a recommendation (**TD-11**).

---

## TD-01: Object Storage Runtime Image (S3-compatible)

**Scope:** Repo-wide

**Capability:** "Serviço de armazenamento de arquivos (vídeos e thumbnails)"

**Context:** The task brief fixes the storage *technology* — "o object storage… não é uma escolha em aberto… você roda MinIO localmente em Docker (mesma API do S3)"; what it leaves to the project is "como usá-lo (organização de buckets/chaves, upload pré-assinado)". That choice is closed and is not reopened here. What became open during this revision is which **image** actually provides that S3 API, because the upstream distribution channel disappeared.

Verified 2026-12-13: `minio/minio` and `minio/mc` are no longer in the registry (see Verification note). `bitnami/minio` still exists but is frozen — `status: active`, `last_updated: 2025-09-19`, and its `latest` tag returns `404: tag not found`. `quay.io/minio/minio` resolves neither `latest` nor the two release tags probed. So every path to a maintained MinIO image is either removed or unmaintained, and this decision must be made explicitly rather than inherited from the brief.

**Options:**

### Option A: Silo (`pgsty/silo`) — community fork of the MinIO server
- Published by Pigsty (formerly `pgsty/minio`); actively released (`last_updated: 2026-12-07`, ~7.8M pulls, `status: active`). It is a drop-in by construction: the S3 API, `MINIO_*` variables, `minio_*` metrics, `x-minio-*` headers, and the on-disk format are unchanged; only the executable, packages, service, and image name are renamed. Serves the S3 API on `9000` and a console on `9001`; ships the client as `mcli` with an `mc` alias; multi-arch; releases carry checksums, SPDX SBOMs, and Sigstore-signed manifests. Apache Paimon and the Pekko S3 connectors both adopted it to replace the removed MinIO test image.
- **Pros:** The only option where the brief's "MinIO locally" stays literally true — migrating is an image-name swap, with zero drift in env keys, healthcheck, `mc`-style bootstrap commands, or S3 behaviour. The S3 code paths exercised here (multipart, presigned URLs, Range) are MinIO's own, so behaviour is known-good rather than hoped-for. Release hygiene (signed manifests, SBOMs) is better than the archived upstream's.
- **Cons:** Licensed **AGPL-3.0** — a strong copyleft license. Running it as a separate container does not make the NestJS application a derivative work, but the license posture should be a conscious choice rather than an accident. It is a fork whose continuity rests on a single upstream (Pigsty), so the longevity risk is governance, not code quality.

### Option B: RustFS (`rustfs/rustfs`)
- Apache-2.0, purpose-built S3-compatible server positioned as a MinIO successor; 1.0 GA; single container with a web console; ~33M pulls (`last_updated: 2026-11-26`).
- **Pros:** Permissive license with no fork-governance question. Single-container topology like MinIO, so the Compose shape is familiar. Broad documented S3 coverage — multipart, versioning, bucket policies, lifecycle, SSE — which covers everything this phase needs.
- **Cons:** Youngest of the candidates: it carried an explicit "not for production" alpha label until recently, so maturity of the multipart/presign edge cases this phase leans on is the principal risk. Its configuration is MinIO-*shaped* rather than identical, so env keys, lifecycle rules, and CORS setup must be re-validated instead of copied — which is exactly the cost Option A avoids.

### Option C: SeaweedFS (`chrislusf/seaweedfs`)
- Apache-2.0; production-proven since roughly 2015 with the longest operational track record of the candidates; ~55M pulls (`last_updated: 2026-12-13`).
- **Pros:** Most mature by operational history and the strongest scaling story (O(1) reads regardless of object count). Apache-2.0. A genuine S3 gateway with a broad feature set.
- **Cons:** Not a single process — a working S3 endpoint needs master + volume + filer + S3 gateway processes, so `compose.yaml` grows several services and their wiring for a phase whose subject is video processing, not storage topology. S3 IAM/policy edge cases differ from AWS, so multipart and presign behaviour would need validation rather than assumption.

### Option D: Chainguard-maintained MinIO (CVE-remediated rebuild)
- Chainguard publishes MinIO containers with upstream CVEs remediated, offered free of charge, signed with SBOM/provenance.
- **Pros:** Keeps the genuine MinIO binary — exactly the implementation the brief names — while remediating the vulnerability the frozen community images ship (CVE-2025-62506, CVSS 8.1, a session-policy bypass enabling privilege escalation; patched upstream in `RELEASE.2025-10-15T17-29-55Z`).
- **Cons:** Requires a Chainguard account and `docker login` against `cgr.dev`, so `docker compose up` is no longer self-contained on a fresh clone — a real onboarding cost for a deliverable that an evaluator must be able to run. Introduces a third-party tier whose free terms and limits the project does not control.

**Recommendation:** **Option A (Silo)** — it is the only option that keeps the brief's MinIO semantics exactly while remaining a plain pull from Docker Hub, so both the "MinIO locally, swap for S3 in production" story and a self-contained `docker compose up` survive. The AGPL-3.0 license is the real cost and should be accepted deliberately: the service runs as an isolated container and no MinIO-derived code is linked or redistributed by the application, but a strongly-copyleft dependency is a posture worth choosing rather than drifting into. **Choose Option B if permissive licensing or non-fork provenance outweighs config fidelity** — the application code impact of switching is confined to `compose.yaml` plus the env keys in TD-02, since all four speak S3. Option C is over-built for this phase; Option D trades a login step for a marginally more authentic binary.

**Decision:** Option A

---

## TD-02: Storage Endpoint Configuration & Object Key Layout

**Scope:** Backend

**Capability:** "Serviço de armazenamento de arquivos (vídeos e thumbnails)"

**Context:** The brief leaves open "como usá-lo (organização de buckets/chaves, upload pré-assinado)". One consequence is unusual enough to decide explicitly: a presigned URL's host is part of its SigV4 signature, so the endpoint baked into a signed URL must be one the **client** can reach — which is never the Compose service name that the API and worker must use. `CLAUDE.md` mandates service-name hosts between containers and states that containers cannot reach the host's `localhost`. Both TD-04 (part URLs) and TD-09 (playback URLs) depend on getting this right, and the env keys chosen here are a cross-component contract (Joi schema + `compose.yaml` + `.env.example` + API + worker).

**Options:**

### Option A: One bucket, two S3 clients (internal endpoint for objects, public endpoint for signing)
- A single bucket with prefix-namespaced keys — `videos/{channelId}/{publicId}/source.<ext>` and `.../thumbnail.jpg`. The storage module exposes two configured clients sharing credentials and `forcePathStyle: true`: an **internal** client bound to the Compose service endpoint (`http://storage:9000`) used for every object operation (`CreateMultipartUpload`, `CompleteMultipartUpload`, `HeadObject`, `PutObject` of the thumbnail, cleanup), and a **signing** client bound to the host-reachable endpoint (`http://localhost:9000` in dev) used only by `@aws-sdk/s3-request-presigner`. Canonical keys: `S3_ENDPOINT_INTERNAL`, `S3_ENDPOINT_PUBLIC`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `S3_REGION`, `S3_FORCE_PATH_STYLE`.
- **Pros:** The only arrangement that satisfies both constraints at once — containers reach storage by service name as `CLAUDE.md` requires, while signed URLs carry a host a browser can actually resolve. Signing is a local computation with no network call, so minting URLs costs nothing per request. One bucket keeps policy, lifecycle rules (including the `AbortIncompleteMultipartUpload` rule that reclaims orphaned parts) and console inspection in one place. Prefixing by `channelId` makes per-channel listing and any future per-channel lifecycle rule possible without a schema change. `forcePathStyle: true` avoids the wildcard-DNS requirement that local MinIO-compatible servers do not meet. The two-endpoint split is exactly the pattern the project's `db` service already follows (`DB_HOST=db`, not `localhost`).
- **Cons:** Two endpoint values to validate and document, and a class of bug where the wrong client signs — signing with the internal client produces URLs that fail only in the browser, which is a slow diagnosis. One env var exists purely to bridge the container/host boundary, so its dev and production values differ in kind, not merely in value.

### Option B: One client, one endpoint reachable from both sides
- A single endpoint value used by the API, the worker, and the presigned URLs, achieved by giving storage a hostname that resolves in all three contexts.
- **Pros:** One configuration value and one client, so signing with the wrong endpoint is structurally impossible. The mental model is simple, and the same value carries over unchanged if a deployment later gives storage a real public hostname that both containers and browsers resolve.
- **Cons:** It does not work locally. The browser cannot resolve the Compose service name, and containers cannot reach the host's `localhost` — `CLAUDE.md` states both. Publishing storage on the host and using `host.docker.internal` fails from the browser for the same reason. The "single value" therefore exists only in a deployment with real DNS, meaning local development would need Option A anyway or a host-file workaround that is not reproducible across machines.

### Option C: Two buckets (videos and thumbnails), one client on a public endpoint
- Separate buckets per artifact type, one client, one endpoint, relying on a publicly reachable endpoint for both object operations and signing.
- **Pros:** Clean artifact separation with independent retention and lifecycle policies — thumbnails and source videos differ by orders of magnitude in size and could later take different storage classes or expiry rules. Simpler per-bucket access policy (thumbnails readable more broadly than sources) and no prefixes inside each bucket.
- **Cons:** Still requires an endpoint that both containers and clients can reach, so it inherits Option B's local-development failure. Doubles the bucket-provisioning and lifecycle configuration to keep in sync for a benefit that prefixes already provide at this scale. Two buckets mean two credential/ policy setups to get right before anything works — more setup risk in the one part of the phase that must demonstrably run under Compose.

**Recommendation:** **Option A (one bucket, two clients)** — it is the only option that works in the project's mandated Docker topology, where browsers and containers cannot share a hostname for storage. A single bucket with prefixes avoids premature separation while still allowing per-channel organisation and the incomplete-multipart lifecycle rule. Options B and C require a DNS arrangement that does not exist locally, which would turn the acceptance criterion "storage subindo via docker compose" into something that only works in production. Note the dependency: if TD-01 chooses an image whose credentials variables are not `MINIO_*`-compatible, the key *names* stay as listed but the container's own root-credential variables change with it.

**Decision:** Option A

---

## TD-03: Video Processing Queue Technology

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** This is the one stack decision the project plan explicitly leaves open: `docs/diagrams/software-arch.mermaid` declares the container as **"Message Queue (TBD)"** and `CLAUDE.md` repeats "**Message Queue** (TBD)". Everything downstream depends on it — how the API publishes work, how the worker consumes it, whether retries and stalled-job recovery exist, and whether a queue service appears in `compose.yaml` at all. The acceptance criteria require real queue infrastructure running under Compose, so "no queue at all" is off the table.

Verified compatibility for the recommended option: `bullmq@6.7.14` (peers `ioredis >=5`, `pg >=8` optional, `redis >=5`; `engines: node >=14.18`) and `@nestjs/bullmq@12.0.2` (peers `bullmq ^3||^4||^5||^6`, `@nestjs/core|common ^10||^11||^12`). The project runs `@nestjs/* ^11` and already has `pg@^8.20`, so both peer ranges are satisfied today. Redis backend requires **Redis 6.2+** (or Valkey/Dragonfly); `redis:8-alpine` was confirmed present in the registry on 2026-12-11.

**Options:**

### Option A: BullMQ on Redis (`@nestjs/bullmq` + `bullmq` + `ioredis`)
- A Redis-backed job queue embedded in the application. `BullModule.forRootAsync()` configures the connection; `BullModule.registerQueue()` declares the queue; a class decorated `@Processor('video-processing')` extending `WorkerHost` implements the consumer via the abstract `process(job, token?)`. Adds one `redis` container to `compose.yaml`.
- **Pros:** First-class NestJS integration — DI-provided `Queue`, decorator-based processors, lifecycle hooks, and `WorkerHost`; the docs confirm a class not extending `WorkerHost` raises `InvalidProcessorClassError`, so the contract is enforced at boot rather than at runtime. The job semantics map one-to-one onto requirements already written down: `attempts` + exponential `backoff` (with jitter) for TD-12's retry policy, and automatic **stalled-job recovery** — the worker runs a `moveStalledJobsToWait()` loop on a 30 s default `stalledInterval`, which is exactly what a worker killed mid-FFmpeg needs. Delayed jobs, priorities, and `removeOnComplete`/`removeOnFail` come for free. Redis 6.2+ is the documented floor and a `redis:8-alpine` container is tiny and starts in under a second, so the "queue visible in Compose" criterion is satisfied unambiguously.
- **Cons:** Adds Redis as a second stateful service to operate and back up. Durability depends on Redis persistence (`appendonly`) and requires `maxmemory-policy=noeviction` — a misconfigured Redis can silently evict queued jobs. Workers must run with `maxRetriesPerRequest: null`; BullMQ forces this for blocking connections and warns if it is overridden by a supplied ioredis instance, so a hand-rolled client is a real footgun.

### Option B: PostgreSQL-backed queue
- Jobs live in the PostgreSQL database already in the stack. Two implementations: `pg-boss` (`v12.41.0`, `engines: node >=22.12.0`, peer `@opentelemetry/api ^1.9.0`), or **BullMQ's own PostgreSQL backend**, which runs the same `Queue`/`Worker` API on PostgreSQL 13+ (14+ recommended) and reuses every BullMQ primitive. No new container in either case.
- **Pros:** Zero new infrastructure — the queue inherits PostgreSQL's durability, backup, and monitoring, and jobs are queryable with plain SQL and can join against domain tables. BullMQ's PostgreSQL backend implements the full datastore-agnostic API (queues, workers, flows, schedulers, rate limiting, prioritization, delayed jobs, dedup, metrics, events), so application code is identical to Option A. No Redis tuning and no eviction risk; the relevant knob is `max_connections` rather than `maxmemory-policy`.
- **Cons:** The queue lives inside the database that also serves the API, so a heavy video backlog competes for connections and WAL throughput with request traffic — the exact resource this phase is told not to disturb. BullMQ's own documented figures (Apple-Silicon laptop, local PostgreSQL, no-op jobs, durable defaults) put processing at roughly **11,000 jobs/s at concurrency 8–32 versus ~18,000 on Redis**, with sequential `add()` close (~7,000 vs ~7,500) and the docs summarising PostgreSQL as "often ~1.5–2× fewer jobs/s". The blocking wait is implemented with `LISTEN`/`NOTIFY` plus a dedicated long-lived connection per worker. Critically for the acceptance criteria, "**fila**, worker e storage reais subindo no Compose" becomes ambiguous: there is no queue service to show, only tables.

### Option C: RabbitMQ (`rabbitmq` container + `amqplib`)
- A standalone AMQP broker. The API publishes to an exchange; the worker consumes from a bound queue with manual acknowledgements.
- **Pros:** The most mature routing model — exchanges, bindings, and topic routing make fan-out and future consumers declarative. Language-agnostic, so a non-Node worker could join later. Durable queues and publisher confirms give at-least-once delivery with a long operational track record.
- **Cons:** It is a message broker, not a job framework: retries, exponential backoff, delayed jobs, and terminal-failure state must be built by hand with DLX/retry queues — all of which BullMQ provides as library behaviour and all of which TD-12 depends on. No NestJS-native worker integration, so `@Processor`-style DI is replaced by manual channel management inside a service. Heaviest container of the candidates and the most configuration to justify in the plan.

### Option D: Amazon SQS, with an SQS-compatible emulator in Compose (`@aws-sdk/client-sqs`)
- The API publishes a job message to an SQS queue; the worker long-polls it and deletes the message on success. Locally, `softwaremill/elasticmq-native` serves an SQS-compatible endpoint on `:9324` as a Compose service; production points the same code at real SQS. Retries use the visibility timeout plus a dead-letter queue with a redrive policy (`maxReceiveCount`), and backoff is applied by the consumer calling `ChangeMessageVisibility`. Consumer wrappers exist (`@ssut/nestjs-sqs@3.0.1`, peers `@nestjs/common|core ^6–^11`; or `sqs-consumer@15.0.5`, `node >=22`), both satisfied by the installed `@nestjs/* ^11` and Node 25.
- **Pros:** Generalises the architecture the brief already endorses — an emulator in Compose swapped for the managed AWS service in production — from storage (MinIO → S3) to the queue, so the project operates no stateful queue service at all and inherits AWS's durability, scaling, and monitoring. The visibility timeout gives at-least-once redelivery for free: a worker killed mid-FFmpeg simply never deletes, and the message reappears — the same recovery property TD-12 asks BullMQ for. A DLQ with `maxReceiveCount` is a native terminal-failure sink mapping directly onto `failed`. Verified quotas are ample for this workload: **1 MiB** per message (the job carries ids, not video), 15-minute max per-message delay, 12-hour max visibility timeout, 14-day max retention, 10-message batches, and near-unlimited standard-queue throughput. No Redis or PostgreSQL tuning, and no eviction risk.
- **Cons:** It is not a job framework, and each gap lands on a decision already drafted: there is **no job scheduler**, so TD-13's `upsertJobScheduler` mechanism does not exist and the sweep needs EventBridge Scheduler or a worker cron; there are **no completion events**, so TD-14's deterministic `waitUntilFinished` await becomes bounded status polling; and there is no native exponential backoff, priority, or dedup — standard queues are at-least-once and may duplicate, so the processor must be idempotent, which duplicate FFmpeg work makes non-trivial. The 30-second default visibility timeout is far shorter than an FFmpeg run on a 10 GB file, so the consumer must heartbeat or every long job is processed twice. For the testing rule this is the sharpest cost: **ElasticMQ documents itself as implementing "a subset of the SQS query (REST) interface"**, so tests prove the integration rather than production SQS behaviour — a weaker guarantee than MinIO/Silo gives for storage, since that is a complete S3 server. The image is distroless (no shell), so the healthcheck must hit ElasticMQ's `/health` endpoint rather than a shell probe, and production additionally requires an AWS account and credentials the project does not otherwise have.

**Recommendation:** **Option A (BullMQ on Redis)** — it is the option whose job semantics map most directly onto requirements already written down: `attempts` and exponential backoff for transient FFmpeg/storage failures (TD-12), 30-second stalled-job recovery for a worker killed mid-transcode, a job scheduler for the sweep (TD-13), and completion events the tests can await deterministically (TD-14 via `waitUntilFinished`). The NestJS integration is native rather than hand-rolled, both peer ranges are already satisfied by the installed `@nestjs/* ^11` and `pg@^8.20`, and adding one small Redis container is the smallest infrastructure delta that still satisfies "o serviço de fila sobe no Compose". **Option D is the strongest challenger, and it is the right choice if the project wants the AWS-managed direction**: it generalises the storage pattern the brief itself endorses (emulator in Compose, managed service in production) and removes the last stateful service from the project's operational surface. Its cost is real and falls mostly downstream — TD-13 and TD-14 would have to be re-decided, and the processor would hand-build backoff, idempotency, and visibility heartbeating — so it should be chosen deliberately rather than by analogy to the storage decision. Option B is attractive operationally but loses precisely on the phase's defining constraint — keeping processing load off the request path's database — and leaves the queue invisible in the Compose topology; it remains the better answer if a second stateful service is unacceptable, and BullMQ's PostgreSQL backend makes that a configuration change rather than a rewrite. Option C would require reimplementing in `nestjs-project/` what Option A provides as library behaviour.

> **Cross-decision warning.** Options A and B supply TD-13's job scheduler and TD-14's completion-event await; Option D supplies neither. If TD-03 is decided as Option D, re-open **TD-13** (mechanism becomes EventBridge Scheduler or a worker cron) and **TD-14** (await becomes bounded status polling) before planning, and carry idempotency into TD-12's failure policy.

**Decision:** Option A

---

## TD-04: Large-File Upload Protocol (10 GB)

**Scope:** Cross-layer

**Capability:** "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance"

**Context:** The 10 GB ceiling is a hard architectural constraint, not a tuning problem. AWS's S3 documentation states a single `PutObject` is limited to 5 GB, that multipart upload is required above that limit, and that multipart is recommended from 100 MB upward. So "one presigned PUT and be done" is not merely suboptimal — it is impossible at the target size. Verified multipart limits: **10,000 parts maximum** (numbered 1–10,000) and **5 MiB–5 GiB per part**, with the 5 MiB floor not applying to the last part. Whatever is chosen defines the upload handshake the client implements, which is why this is `Cross-layer`.

**Options:**

### Option A: Presigned multipart upload, direct to object storage
- The API never receives file bytes. On `POST /videos` it pre-registers the draft and calls `CreateMultipartUpload`; on `POST /videos/:id/upload/parts` it returns one presigned `UploadPart` URL per requested part number. The client slices the file and PUTs each part straight to object storage, then reports the collected part/ETag list (TD-05, TD-06). A 64 MiB part size yields ~160 parts for 10 GB — comfortably inside both the 5 MiB floor and the 10,000-part ceiling, and fine-grained enough to resume well. Note from the SDK source: the presigner forces `x-amz-content-sha256: UNSIGNED-PAYLOAD`, so part integrity cannot rely on a signed payload hash and the bucket must expose `ETag` via CORS or the browser cannot read the part identifier.
- **Pros:** The API's role is bounded by the number of parts, not the number of bytes — this is exactly the "sem impacto na performance" requirement and it directly satisfies the anti-criterion about passing 10 GB through the API. Parts upload in parallel, so throughput is not capped by one HTTP connection. Each part retries independently, so a dropped connection costs one part rather than the whole file — the plan's "permita retomar em caso de falha de conexão" attention point. Zero API egress for video data, and horizontal API scaling stays decoupled from upload concurrency.
- **Cons:** Real client-side complexity: slicing, uploading, collecting ETags, and retrying. Storage must be reachable from the client's network, and CORS must expose `ETag` (and the bucket needs the correct allowed-origins/allowed-headers configuration) or every browser upload fails at completion. Pre-registering before any bytes arrive means abandoned uploads leave a `draft` row plus orphaned parts, which need TD-13's sweeper.

### Option B: API-proxied streaming upload
- The client posts `multipart/form-data` to the API; the API pipes the incoming stream into a multipart upload against storage, part by part, without buffering the whole file in memory.
- **Pros:** Simplest client — one ordinary form POST, no storage credentials or signed URLs ever leave the server, and CORS concerns disappear. The API can validate size and MIME type while bytes flow and can enforce authorization on every byte. Works from any client that can reach the API, with no requirement that storage be publicly reachable.
- **Cons:** 10 GB traverses the API on both legs (in from the client, out to storage), consuming API bandwidth, connections, and event-loop time for the duration of every upload — the concrete failure mode the anti-criteria call out. A connection drop means re-uploading from the start unless chunked resumption is reimplemented on top. Upload throughput is bounded by a single stream rather than parallel parts, and API capacity planning becomes a function of upload concurrency.

### Option C: tus resumable upload protocol via a `tusd` sidecar
- A dedicated `tusd` container implements the tus resumable-upload protocol and writes the object through its S3 backend. The API pre-registers the draft and issues an upload token; `tusd` hooks notify the API on completion.
- **Pros:** Resumability is the protocol's purpose rather than an add-on — the client resumes a 10 GB upload across browser restarts and network changes via an `Upload-Offset` handshake, the strongest answer to the "retomar em caso de falha" requirement. The API stays out of the data path. Well specified, with client libraries in most ecosystems.
- **Cons:** Introduces an additional runtime service and a protocol the project's frontend must adopt wholesale, committing Fases 04–07 to tus whether or not they need it. It duplicates capability S3 multipart already provides natively, so the project would own two upload state models (tus offsets *and* S3 parts). The `tusd` → API completion hook is a second completion path alongside TD-06's, doubling the surface to test.

**Recommendation:** **Option A (presigned multipart direct-to-storage)** — it is the only option that satisfies the 10 GB requirement and the "sem impacto na performance" requirement with the same mechanism. Option B is disqualified by the phase's own anti-criterion. Option C solves resumability well but pays for it with a fourth service and a protocol lock-in that the S3 multipart API already covers, so its benefit over Option A is marginal relative to its cost. The client-side complexity of Option A is real but is the frontend's share of a `Cross-layer` contract that has to be written down once anyway.

**Decision:** Option A

---

## TD-05: Upload Session State & Resumability

**Scope:** Backend

**Capability:** Transversal — covers: "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance", "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload"

**Context:** A 10 GB upload is long enough that interruption is the normal case. Once TD-04 puts the bytes outside the API, the API's remaining job is to know *which parts already landed* so it can re-issue presigned URLs for the ones that did not. That is a question about where the source of truth for the in-flight multipart upload lives. Depends on TD-04.

**Options:**

### Option A: Server-tracked session (parts persisted in the database)
- The API creates the multipart upload and persists `uploadId` on the video row plus one row per part in a child table (`part_number`, `etag`, `size`). The client reports each part's ETag as it finishes; a `GET` on the session returns the part numbers still missing, each with a freshly presigned URL.
- **Pros:** Resumption survives everything — page reload, browser restart, different device, API redeploy — because the state is in the database rather than client memory. Abandoned uploads become detectable and cleanable: the API can enumerate live multipart uploads, abort the storage-side ones, and expire stale drafts, which is otherwise impossible and is what TD-13 needs. Re-issuing part URLs is trivial, and the presigned URL lifetime can stay short since the *session*, not the URL, persists. Gives an auditable record of what was received, which TD-12's failure policy uses.
- **Cons:** A write per part (~160 writes for a 10 GB upload) and one extra table with its own migration. The client must report ETags, an extra round trip per part unless batched. The API and storage can disagree if a part upload succeeds but its report is lost — reconciliation must treat the storage-side `ListParts` as authoritative at completion time rather than trusting the row set alone.

### Option B: Stateless client-authoritative session
- The API only presigns. The client holds `uploadId` and the `(partNumber, ETag)` list in memory or browser storage and submits the complete list at completion; the API validates and calls `CompleteMultipartUpload`.
- **Pros:** Smallest API surface and no new table — the endpoint set is essentially "presign a part" and "complete". No per-part writes, so the upload path stays maximally cheap. Matches how the AWS SDK's own high-level `Upload` helper works, so a client using that SDK needs almost no custom code.
- **Cons:** Resumption is lost exactly when it is needed most — a closed tab discards the part list, and the client cannot reconstruct it because listing parts requires credentials it does not have. The API cannot distinguish an abandoned upload from an in-progress one, so orphaned parts accumulate until a lifecycle rule sweeps them. No server-side visibility for debugging a stuck upload.

### Option C: Client-side S3 SDK with scoped temporary credentials
- The API issues short-lived, policy-scoped temporary credentials; the client's AWS SDK performs `CreateMultipartUpload`, part uploads, and `CompleteMultipartUpload` itself. The API learns of completion out of band.
- **Pros:** The richest client experience — the SDK's managed uploader handles concurrency, part sizing, retries, and resume with little custom code. Fewer API round trips (credential issuance plus completion notification). The SDK reads its own part list via `ListParts`, so client-side resume works without server state.
- **Cons:** Requires the storage service to expose an STS endpoint and the API to own a scoped-policy issuance flow, plus re-issuance as credentials expire mid-upload — a materially larger security surface than signing URLs, and one that must be got right rather than merely configured. Completion is signalled by a client holding write credentials, weakening the authorization boundary. Local MinIO-compatible STS behaviour differs enough from AWS that "same API in production" becomes an assumption to verify rather than a given.

**Recommendation:** **Option A (server-tracked session)** — the plan explicitly calls out resuming after a connection failure as an attention point, and only a server-side record delivers that across a reload. The extra table and per-part writes are a small price against an upload path still entirely free of video bytes, and the same table makes orphan cleanup and TD-12's failure transitions implementable. Option B fails on resumability; Option C buys a better client SDK story at the cost of an STS credential-issuance flow this project does not otherwise need.

**Decision:** Option A

---

## TD-06: Upload Completion Trigger

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** With TD-04 chosen, the API is not in the data path, so nothing tells it when the object has actually been assembled. It has to be told — either by the client or by the storage service. This decides which component owns the `draft → processing` transition and enqueues the processing job (TD-03), and it is the point where a video either becomes real or gets stuck. Depends on TD-04 and TD-05.

**Options:**

### Option A: Explicit client completion callback
- The client, having uploaded all parts, calls `POST /videos/:id/upload/complete` with the part/ETag list. In that single request the API calls `CompleteMultipartUpload`, verifies the resulting object (`HeadObject` for size, or `ListParts` cross-check against the server-tracked rows), sets status to `processing`, and enqueues the processing job.
- **Pros:** One request is the single transactional point where the object is finalized, the status advances, and the job is published — so there is no window in which a video is processed but unregistered, or registered but never processed. Authorization rides on the existing global JWT guard, so only the owner can complete their own upload. Errors return synchronously and the client can retry immediately. The submitted part list is validated against what the server already recorded (TD-05), catching a client that misreports its upload.
- **Cons:** Depends on the client calling back — one that crashes after its last part leaves a complete-but-unregistered object until TD-13's sweeper finds it. Completion inherits API availability. A malicious client could complete with a truncated part list, so the server must verify against storage rather than trust the payload.

### Option B: Storage event notification (bucket webhook)
- Storage is configured with a bucket notification that POSTs an event to an internal API endpoint whenever an object is created. The API treats `s3:ObjectCreated:*` for a `videos/` key as the completion signal and enqueues the job.
- **Pros:** The signal comes from the component that actually knows the object exists, so it cannot be forged by a client and does not depend on client behaviour. Truly event-driven: completion is detected even if the uploading client vanishes. Decoupled — object creation for any reason triggers processing.
- **Cons:** Authorization moves from the JWT guard to an endpoint that must authenticate the storage service instead — a new trust boundary to design and test. Notification delivery semantics (retries, ordering, at-least-once) become part of the correctness argument, and a missed notification means a permanently stuck video with no client-visible error. Notification configuration is a service-specific surface (TD-01) that would need revalidation if the image changes. Deriving *whose* video was created requires parsing ownership out of the object key, and `UploadPart` activity creates no final object, so the event fires only at complete — meaning the API still needs a part list from somewhere, pushing part tracking onto the server (TD-05 Option A) regardless.

### Option C: Reconciliation sweeper as the primary trigger
- No client callback and no notification: a scheduled job lists in-progress multipart uploads and recently created objects, matches them to `draft` videos, completes any whose parts are all present, and enqueues processing.
- **Pros:** No client cooperation required, so client bugs and crashes cannot break the pipeline. Naturally idempotent and self-healing — it converges on the correct state regardless of how the system got there. Also covers orphan cleanup for free.
- **Cons:** Latency between "upload finished" and "processing started" is bounded by the poll interval, so the user-visible `draft → processing` transition becomes slow and less predictable. Costs a recurring listing of storage state that does not scale with the number of videos. As the *only* mechanism it makes the happy path depend on a background schedule, which is a harder state machine to test than a request that either succeeds or fails.

**Recommendation:** **Option A (explicit client completion callback) as the primary trigger, with Option C's sweeper present as a safety net (see TD-13)** — Option A gives a single synchronous, authorization-checked, testable point where the object is finalized, the status advances, and the job is published, which is the shape TD-14's tests want. Option B's advantage — not trusting the client — is worth less than it appears, because the API must verify against storage at completion regardless. Option C is genuinely needed, but for abandoned and crashed uploads: as a complement, not as the path every normal upload takes.

**Decision:** Option A

---

## TD-07: Video Worker Runtime & Process Topology

**Scope:** Backend

**Capability:** "Serviço de processamento em segundo plano (filas)"

**Context:** `software-arch.mermaid` declares a distinct **"Video Worker (FFmpeg)"** container, and the acceptance criteria require it to run under Compose. The open question is not *whether* there is a separate container (there is) but what runs inside it and how much of the API's module graph it boots. Depends on TD-03. Note that the current `Dockerfile.dev` (`FROM node:25.6.0-slim`, `CMD tail -f /dev/null`) is shared by the API container and is a dev bind-mount shell, not a production image — whichever option is chosen must decide how the worker's image differs.

**Options:**

### Option A: Dedicated worker entrypoint over a restricted module graph
- A second Compose service (`video-worker`) built from the same codebase, started with a dedicated bootstrap (`src/worker.ts`) that calls `NestFactory.createApplicationContext(WorkerModule)`. `WorkerModule` imports only what processing needs: TypeORM, the storage module, the queue registration, and the video-processing service. No HTTP adapter is created.
- **Pros:** The worker's dependency surface is exactly its job, so a misconfigured mail, throttler, or Swagger dependency can never prevent the worker from starting, and the worker cannot accidentally serve HTTP. Boot time and memory are smaller because controllers, global guards, filters, and the Swagger document are never instantiated. The failure domain is separate: an FFmpeg-induced process exit cannot take the API down, and the API can be redeployed without interrupting an in-flight transcode. Still one codebase and one lockfile, so entities, repositories, and the `@Processor` class are shared rather than duplicated — which is also what makes `@nestjs/bullmq`'s decorator-based processor usable. Aligns with the project's own Working Principles, which call for extracting responsibilities instead of letting a module accumulate ones that are not its own.
- **Cons:** A second entrypoint and a second Compose service definition to keep in sync. Because the worker imports its own module subset, adding a module to the API does not automatically reach the worker — a mismatch surfaces only at runtime, as a missing provider when the worker boots.

### Option B: Dedicated worker entrypoint over the full `AppModule`
- Same separate container and `createApplicationContext()` bootstrap, but the context is created over the existing `AppModule`, so the worker boots the entire application without binding HTTP.
- **Pros:** Nothing to keep in sync — the worker gets every provider the API has, so a new module reaches both automatically. One module graph, one mental model, and no "which modules does the worker need" question. Fewest new files.
- **Cons:** Boots auth, mail, throttling, and Swagger-document machinery in a process that uses none of it — wasted memory and startup time on every worker restart, and an unrelated broken module blocks video processing. Controllers and `APP_GUARD`/`APP_FILTER` providers are instantiated for no reason, the kind of latent coupling that later makes the worker fail for reasons unrelated to videos.

### Option C: Worker inside the API process
- The API container also registers the BullMQ processor; no separate worker container. Scale is achieved by scaling the API.
- **Pros:** Simplest possible topology — one service, one entrypoint, no duplicated Compose definition, no module-graph drift. Lowest job latency since no separate process is involved, and fewest moving parts to test.
- **Cons:** Directly contradicts the required Compose topology ("Object storage, fila e worker subindo via docker compose") and the architecture diagram's separate worker container. FFmpeg is CPU- and memory-hungry, so a transcode would contend with request handling in the same container and could cause the API to miss its own health checks. A worker crash becomes an API outage, and scaling the API would wrongly also scale worker concurrency.

**Recommendation:** **Option A (dedicated entrypoint over a restricted module graph)** — it is the only option that gives the worker its own container, its own failure domain, and its own resource profile while still sharing entities, repositories, and the processor class with the API. Option C is disqualified by the acceptance criteria. Option B's "nothing to sync" advantage is precisely the coupling the project's Working Principles warn against — a worker should own its dependencies, not inherit the API's.

**Decision:** Option A

---

## TD-08: FFmpeg Provisioning & Invocation

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** Processing needs both binaries from the FFmpeg suite: `ffprobe` for container/stream metadata (duration, resolution, codecs) and `ffmpeg` for extracting a frame into a thumbnail. Where those binaries come from, and whether a wrapper library mediates the calls, decides the worker image's size, its reproducibility, and how much of the failure mode the code can observe. Depends on TD-07, since the binaries must land in whatever image the worker uses.

**Options:**

### Option A: OS package (`apt-get install ffmpeg`) in a worker-specific image + direct `child_process.spawn`
- `ffmpeg`/`ffprobe` come from Debian's repositories as a normal image layer. A small NestJS service builds the argument vectors and spawns the binaries, parsing `ffprobe -print_format json -show_format -show_streams` for metadata and running `ffmpeg -ss <offset> -frames:v 1` for the thumbnail.
- **Pros:** One deterministic, cacheable image layer with Debian's security stream behind it — nothing is fetched at `npm install` time, which is the failure mode that breaks container builds behind CI proxies and corporate registries. Both binaries are guaranteed present and mutually consistent. Direct spawn keeps the failure surface explicit: exit code, signal, and stderr tail are available to the processor, which is exactly what TD-12's failure policy and TD-14's tests assert on. No extra runtime dependency in `package.json`.
- **Cons:** Adds roughly 400–500 MB to the image. Because `Dockerfile.dev` is currently shared with the API container, installing there would fatten the API image too, so the worker needs its own Dockerfile or a multi-stage target — one more file to maintain. Argument construction is hand-written and untyped, so stream parsing needs its own unit tests.

### Option B: npm-bundled static binaries (`ffmpeg-static`, `@ffprobe-installer/ffprobe`) + direct spawn
- The binaries ship as npm packages resolved from `node_modules` at runtime. Invocation code is otherwise identical to Option A.
- **Pros:** No OS-level dependency and no image-layer size cost in the Dockerfile itself. Version-pinned through `package.json` alongside every other dependency, so the FFmpeg version is visible in the lockfile and reproducible from it. Works unchanged if the runtime image later switches to distroless or Alpine without apt.
- **Cons:** Binaries are downloaded during `npm install` (postinstall from GitHub releases), so builds need outbound network to a second host — historically the most common cause of "FFmpeg not found" in containerised Node projects. `@ffprobe-installer/ffprobe` was last published in 2023 and its per-platform packaging (`@ffprobe-installer/ffprobe-linux-x64`) must be installed or the path is missing at runtime in the container. Adds tens of MB to `node_modules`, which in this project is a host bind-mounted volume in dev.

### Option C: `fluent-ffmpeg` (or the `@gumlet/fluent-ffmpeg` fork) wrapper
- A chainable wrapper that builds the FFmpeg command line, exposes `ffprobe()` metadata as a promise, and supports progress events.
- **Pros:** Expressive API — `ffmpeg(input).screenshots({...})` and `ffmpeg.ffprobe(path)` replace hand-built argument arrays, so calling code reads more declaratively, and progress reporting is available if processing progress is ever exposed. Still requires the binaries from Option A or B underneath, so it composes with either.
- **Cons:** Upstream `fluent-ffmpeg` is **deprecated on npm** — v2.1.3 carries "Package no longer supported" — so adopting it means adopting an unmaintained dependency on day one; the maintained path is a third-party fork of a deprecated library. It resolves binaries by searching `PATH` and environment variables, reintroducing the "FFmpeg not found" opacity Option A avoids, and it hides the raw exit code and stderr behind its own error wrapping.

**Recommendation:** **Option A (apt-installed binaries in a worker-specific image, direct `spawn`)** — the project's base image is already Debian-based with apt available, so Option B's central argument ("static binaries avoid an OS package") inverts here: the apt package is the *more* reproducible choice because nothing is fetched at install time and no 2023-era platform package pins the runtime path. Option A also gives the processor direct visibility into exit codes and stderr, which both the failure policy and the tests depend on. Option C is ruled out on maintenance grounds — taking a dependency whose own npm metadata declares it unsupported is not a trade-off worth making for a more declarative API over two commands.

**Decision:** Option A

---

## TD-09: Streaming & Download Delivery

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** Two capabilities share one delivery mechanism: playing a video without downloading it entirely (which requires HTTP byte-range support so the player can seek) and letting the user download the file. Object storage implements Range / `206 Partial Content` natively; the decision is whether the API stays out of the byte path. This fixes the URL contract the frontend player consumes from Fase 05, hence `Cross-layer`. Paired with TD-10, which decides who is allowed to obtain such a URL.

**Options:**

### Option A: Presigned GET URLs minted on demand by the API
- On request, the API returns a short-lived presigned `GetObject` URL (as a JSON field or via `302`). The client requests that URL, adding its own `Range` header; storage answers `200` for a full fetch or `206 Partial Content` with `Content-Range` for a ranged one. The same signing call with `response-content-disposition=attachment` produces the download variant.
- **Pros:** Storage already implements Range/`206`/`Accept-Ranges` correctly, including the multi-range and `If-Range` cases a video player exercises — reimplementing that in NestJS would be reinventing a solved problem with subtle bugs. The API's cost per playback is one signing operation regardless of file size, and no video byte passes through the API. Streaming and download are one code path differing only in a signing parameter, so there is one implementation to test. Because the URL is minted per playback session, expiry can be short and revocation is possible by declining to mint a new one. Note the hard limit verified against AWS docs: SigV4 presigned URLs max out at **7 days**, and expire sooner if the signing credentials are temporary — so the API must mint on every playback rather than store a URL.
- **Cons:** The storage endpoint must be reachable from the client, which is why the signing host must be the public endpoint of TD-02 rather than the Compose service name. The URL is a bearer token: anyone holding it can fetch the object until it expires, so its lifetime *is* the access-control boundary. Since `<video>` elements cannot attach an `Authorization` header, the client must call the API first to obtain the URL — an extra round trip before first byte.

### Option B: API byte-range proxy
- The API reads the incoming `Range` header, issues a ranged `GetObject` to storage, and relays the stream back with `206`, `Content-Range`, `Accept-Ranges`, and `Content-Length` set from the storage response. Full requests are a plain streamed `200`.
- **Pros:** The storage URL and its credentials never leave the server, so object keys, bucket names, and the storage endpoint stay private — useful if storage is never meant to be exposed. Authorization can be evaluated per request *and per byte*, allowing true revocation mid-stream and per-range policy (e.g. block full-file download while allowing playback). Range handling is uniform even if a backend's range semantics differ from S3's.
- **Cons:** All 10 GB of a download and every streaming byte traverse the API, reintroducing exactly the bandwidth and connection cost TD-04 deliberately removed from the upload path. A slow or seeking client holds an API connection open for the session's duration. The proxy must be correct on partial-content edge cases itself — `416` for an unsatisfiable range, `If-Range`, multi-range responses — and any error produces the classic broken-seek bug. It only meets "streaming without requiring full download" if the proxy is right.

### Option C: Anonymous-read bucket with public object URLs
- The bucket or a prefix allows anonymous reads; the video's URL is built directly from its public identifier plus the storage endpoint. No signing, no expiry.
- **Pros:** Simplest possible mechanism — no signing call, no expiry handling, no redirect, and URLs are stable and cacheable by any CDN or browser. Range requests are handled by storage exactly as in Option A. Playback latency is lowest because there is no API round trip before the first byte.
- **Cons:** Access control becomes unknowable — a public URL cannot be revoked, so any leaked URL stays valid forever. Incompatible with Fase 04, which needs `unlisted` videos visible only via link and private drafts invisible; an anonymous-read prefix cannot distinguish them. Makes per-user authorization on download impossible and turns the object key into the sole secret. `CLAUDE.md`'s "Anonymous users can watch freely" applies to *published* videos, not drafts, so a blanket public bucket contradicts the domain model.

**Recommendation:** **Option A (presigned GET URLs minted on demand)** — it delegates the hard part (correct byte-range semantics for seeking) to the component that already implements it, keeps the API out of the byte path, and unifies streaming and download behind one operation. Option C's simplicity is not worth losing revocation, which Fase 04's visibility rules require. Option B is the right choice only if storage must remain unreachable from clients, at the cost of running all video traffic through the API — the same cost TD-04 rejects for uploads.

**Decision:** Option A

---

## TD-10: Playback & Download Authorization Policy

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** The project applies a **global JWT guard**, so every route is authenticated unless explicitly opened — meaning "who may stream this video" is a decision the implementation must make consciously rather than inherit. It is `Cross-layer` for a mechanical reason worth stating: an HTML `<video>` element cannot attach an `Authorization` header, so whether playback is authorized at the *minting* call (TD-09) or at the *byte* call changes what the frontend must do. It also has to be settled in Phase 03 because the endpoints exist here, even though the visibility model (public/unlisted/private) is Fase 04's subject.

**Options:**

### Option A: Owner-scoped in Fase 03; visibility extended in Fase 04
- The stream/download endpoints stay behind the global JWT guard; the service asserts that the video's channel is the requesting user's channel. No `visibility` column is introduced now. Fase 04 adds visibility and relaxes the check, keeping the same endpoint shape.
- **Pros:** Smallest correct surface, and it does not decide Fase 04's visibility model a phase early. It is defensible on the domain as it exists today: Phase 03 has no publish flow — status is `draft → processing → ready/failed` and nothing is "published", so there is no legitimately anonymous video to serve yet. Authorization is enforced at the minting call, where the guard already runs, so no signed-URL-as-capability reasoning is needed. Trivially testable: owner succeeds, non-owner gets 403/404, anonymous gets 401.
- **Cons:** Anonymous playback — a stated project premise — does not work in this phase, so "streaming funcionando" is demonstrable only as an authenticated flow. A reviewer expecting the premise to be visibly satisfied may read it as under-delivery. Fase 04 must remember to relax the check, and doing so is a behaviour change to an already-tested endpoint.

### Option B: Introduce `visibility` now and enforce it server-side on a public route
- Add a `visibility` field (`private` / `unlisted` / `public`) with `private` as the default, mark the stream/download endpoints `@Public()`, and enforce visibility in the service: `private` requires ownership, `unlisted` is reachable by anyone holding the id, `public` by anyone.
- **Pros:** Anonymous playback works immediately, matching the project premise without waiting a phase. The visibility model — which Fase 04 must build anyway — is settled once, in one place, with its enforcement tested before any UI depends on it. The endpoint contract does not change in Fase 04, so Fase 04 becomes additive (management endpoints and UI only) rather than a revision of shipped behaviour.
- **Cons:** Pulls a Fase 04 domain concept into Phase 03, so this document would be deciding scope the phase descriptions assign elsewhere — the opposite risk to Option A's. Requires a migration column, a default that is safe for existing rows, and tests spanning three visibility values in a phase already dense with infrastructure. Opening a route on a global-guard application is the kind of change that silently widens the attack surface if the service-level check is ever bypassed.

### Option C: Id-as-capability — public mint endpoint gated only on status
- Any caller who knows the public id (TD-11) can mint a playback URL for a video whose status is `ready`; drafts and in-processing videos refuse. No ownership or visibility check.
- **Pros:** Simplest possible policy — one status check, no ownership join, no visibility column, and playback works for everyone as soon as the video is processed. Matches the "unlisted by default" behaviour many platforms use, where the link itself is the grant. Minimal code and minimal test surface.
- **Cons:** Makes unguessable ids the entire access-control mechanism, so a leaked or shared id is permanent, unrevocable access — TD-11's shorter id (11 characters) narrows brute-force resistance compared with a UUID. Because Phase 03 has no notion of "published", every `ready` video would be world-readable the moment it finished processing, which contradicts the draft intent of the pre-registration flow and would need to be tightened in Fase 04 anyway.

**Recommendation:** **Option A (owner-scoped in Fase 03)** — it is the smallest policy that is correct for the domain as it exists: with no publish flow in this phase, there is no published video to expose, so opening playback would grant access that no requirement asks for yet. It also avoids this document deciding Fase 04's scope, which the pipeline assigns to that phase. The acceptance criterion "streaming funcionando" is satisfied by an owner-scoped ranged fetch. **If the evaluation expects anonymous playback to be demonstrable in this phase, Option B is the intended alternative** — it costs one migration column and one service-level check, and the frontend's behaviour (always obtain the URL from the API, never embed a raw storage URL) is identical under both.

**Decision:** Option A

---

## TD-11: Unique Public Video Identifier

**Scope:** Backend

**Capability:** "URL única por vídeo, sem conflito com outros vídeos"

**Context:** Every video needs a URL segment that is stable, collision-free, and safe to publish. The project's existing convention is a `uuid` primary key generated by PostgreSQL — `@PrimaryGeneratedColumn('uuid')` appears in `User`, `Channel`, `RefreshToken`, and `VerificationToken`. So the question is whether that primary key *is* the public identifier or whether a separate one is introduced. The storage key layout (TD-02) and the playback URL (TD-09) both derive from this choice.

A verified constraint changes the option set: **`nanoid@6.0.2` declares `engines: node ^22 || ^24 || >=26`, which excludes Node 25**, and the project's image is `FROM node:25.6.0-slim`. Installing nanoid v6 there produces an `EBADENGINE` warning, and any tooling run with `engine-strict` would fail outright. `nanoid@5.1.16` declares `node ^18 || >=20` and is compatible as-is.

**Options:**

### Option A: Dedicated short random `public_id` from Node's built-in `crypto`
- A new unique column (e.g. `public_id`, 12 url-safe characters) alongside the UUID primary key, generated at draft creation from `crypto.randomBytes` encoded as `base64url`. Public URLs and object keys use `public_id`; the UUID stays internal.
- **Pros:** Short, opaque, URL-safe, and collision-free by construction — a unique index plus retry-on-conflict satisfies "sem conflito com outros vídeos" without a coordinated counter. Adds **no dependency**, so the Node-25 `engines` conflict above cannot arise, and the project already generates random values this way (`randomBytes` in `channels/nickname.util.ts`, `crypto.randomBytes(32)` and `crypto.randomUUID()` in `auth/auth.service.ts`), so the pattern is established and reviewable against existing code. Decouples the public surface from the primary key, so keys can be rotated or the PK changed without breaking shared links, and enumeration is impractical.
- **Cons:** A second identifier per video and a second unique index, so code and tests must keep "the id" and "the public id" straight. Migrations and seeds must populate it, and every read path must know which one it is addressing. Slightly larger rows and one more field to expose in API contracts.

### Option B: Dedicated short random `public_id` from `nanoid`
- The same column and layout as Option A, but generated by `nanoid` with a custom alphabet and size.
- **Pros:** Purpose-built and well-tested for exactly this job, with a documented collision-probability calculator to justify a chosen length, and a `customAlphabet` helper for a specific size. Slightly more expressive call site than manual `randomBytes` encoding.
- **Cons:** Either pin `nanoid@5.1.16` on Node 25 — carrying a deliberately old major until the base image advances — or upgrade the base image to an even-numbered LTS (`^22`/`^24` or `>=26`) before adopting v6, which is an infrastructure change this phase does not otherwise need. So the choice adds either a version-pinning chore or a base-image change purely to obtain a generator the standard library already provides.

### Option C: The UUID primary key as the public path segment
- The existing `id` column is used directly: `GET /videos/{uuid}`, `GET /videos/{uuid}/stream`, and object keys built from the same value.
- **Pros:** Zero new columns, zero new indexes, and zero collision handling — uniqueness is guaranteed by the primary key. Consistent with `User` and `Channel`, which are addressed by UUID today. No extra indirection, so exactly one identifier to reason about across API, database, and storage keys.
- **Cons:** A 36-character path segment is long for a shareable URL and carries no meaning. Publishing the primary key exposes internal database identifiers, making enumeration attempts indistinguishable from legitimate traffic and coupling any future primary-key change to already-shared URLs. UUIDv4 is a poor fit for a human-readable short link.

### Option D: Title-derived slug with a uniqueness suffix
- Slugify the title (`my-first-video`) and append a short suffix on conflict. Generated when the draft is created and treated as immutable thereafter.
- **Pros:** Human-readable, self-describing URLs, good for sharing and for SEO if a public site is ever built — users can recognise a link without decoding an opaque value. A common convention for content platforms, so it matches reader expectations.
- **Cons:** Requires slugification with transliteration and truncation, and the project's `channels/nickname.util.ts` already demonstrated the edge-case cost of that job (empty results, special characters, reserved words) for channel handles. Worse here, the draft's title may not exist yet at pre-registration time — the video is a draft *during* upload, before it is named — so the slug would come from a placeholder or be regenerated later, and a title change then either breaks the URL or needs redirect history. Conflict suffixes need a retry loop over an index anyway.

**Recommendation:** **Option A (built-in `crypto`, `base64url`)** — it delivers everything the short-id options promise while adding no dependency and therefore no exposure to the Node-25 `engines` mismatch that currently affects nanoid v6. The generator is three lines over an API the project already uses in two modules, which makes it easier to review than a new package. Option C would work but leaks internal identifiers and produces unnecessarily long URLs; Option D's readability cost was already paid once in this project and is aggravated by the draft-time naming problem. **If nanoid is preferred, pin `5.1.16`** rather than downgrading nothing and shipping an engine warning.

**Decision:** Option A

---

## TD-12: Video Status Lifecycle & Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo", "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance"

**Context:** The acceptance criteria require the cycle `rascunho → processando → pronto/erro` to be reflected in the database, and the brief asks what happens when processing fails. Two failure classes must be distinguished: a **processing** failure (FFmpeg cannot read the file, storage unavailable) and an **upload** failure (the client never finishes). Network I/O has transient failures as its normal state, so whether a failure retries or terminates is a policy decision with real consequences for stuck videos. Depends on TD-03 (retry primitives) and TD-06 (completion trigger).

**Options:**

### Option A: Single enum column with automatic retries, plus a stale-draft sweeper
- One `status` enum column (`draft`, `processing`, `ready`, `failed`) with transitions owned by the API on completion and by the worker during processing. The job carries `attempts: 3` with exponential backoff; exhausting them writes `failed` plus a stored error reason. A periodic sweeper (TD-13) marks `draft` videos whose upload session has gone stale as `failed` and aborts their orphaned multipart uploads.
- **Pros:** Covers both failure classes with two small mechanisms. Automatic retries absorb the dominant failure mode — transient FFmpeg or storage I/O on a large file — without human intervention, and BullMQ's stalled-job recovery means a worker killed mid-transcode is retried rather than silently lost. `failed` remains a terminal, queryable state, so the Fase 04 dashboard has a definite row to render and a retry action can be added later without a schema change. The sweeper is required regardless of the queue choice, because abandoned multipart parts are billed until aborted. One column keeps every read path trivial.
- **Cons:** Retries lengthen the visible failure latency (three attempts with backoff before `failed`), so a client polling status sees `processing` for longer than the work took. Storing the error reason means deciding what is safe to persist from FFmpeg's stderr. The sweeper adds a scheduled process whose interval is a tunable affecting both cleanup promptness and orphan-storage cost. Concurrent writes (API completing while the sweeper expires) need a guard so a late completion cannot resurrect an expired draft.

### Option B: Single enum column, no automatic retries
- Same enum, but a failed job transitions the video straight to `failed`. Recovery is a manual re-process endpoint that re-enqueues the job.
- **Pros:** Completely deterministic and easy to test — a job either succeeds or the video is `failed`, with no intermediate attempt states. No retry-related duplicate work, so a genuinely corrupt file fails fast instead of being attempted three times. Fewer moving parts in the processor and no backoff parameters to tune. Manual re-processing gives an operator a clear, auditable action.
- **Cons:** Throws away recoverable failures — a transient network blip between worker and storage, or a momentary OOM, permanently fails a 10 GB upload that took minutes to complete. For a pipeline whose inputs are large and whose dominant risk is I/O, that is the wrong default. Creates an operational burden: someone must notice `failed` rows and act, or videos stay broken indefinitely, making behaviour depend on human availability — exactly what a background queue exists to avoid.

### Option C: Separate job/attempt table with derived status
- A `video_processing_jobs` table records every attempt with its outcome, error, and timestamps; the video's effective status is derived from its latest job row.
- **Pros:** Full processing history is preserved — every attempt, duration, and error is queryable, which is genuinely useful for diagnosing why a specific video fails. Status is derived rather than stored, so it cannot drift from reality. Naturally supports additional processing stages later (metadata, then thumbnail, then transcoding) as distinct job rows, and makes metrics like retry rate a single query.
- **Cons:** Duplicates state the queue already owns — BullMQ maintains job attempts, failures, and their errors, so this is a second copy to keep in sync, and drift between them becomes its own class of bug. Every status read becomes a join or subquery against the latest job, so the hot path is more expensive than a column read. Requires a table, migration, entity, and repository logic whose value is observability the queue already provides. More schema than the acceptance criteria's "ciclo de status refletido no banco" asks for.

**Recommendation:** **Option A (single enum with automatic retries plus a stale-draft sweeper)** — the two mechanisms map exactly onto the two failure classes the requirements describe, and automatic retries are the correct default for a pipeline dominated by large-file I/O and external process failures. Option B's determinism is appealing for testing but converts ordinary transient noise into permanent failures for uploads that are expensive to repeat. Option C buys diagnostic history that BullMQ already stores, at the cost of a second source of truth for the same state.

**Decision:** Option A

---

## TD-13: Stale-Upload Reconciliation & Sweeper Scheduling

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance"

**Context:** TD-04 (pre-registration before any bytes arrive), TD-05 (server-tracked part rows) and TD-06 (client-driven completion) together guarantee that some uploads never finish: the client crashes, the tab closes, the network dies. Those leave a `draft` row plus stored multipart parts that are billed until aborted, and TD-12's failure policy depends on something eventually expiring them. This decision is the mechanism that runs that reconciliation. Depends on TD-03, TD-05, TD-06 and TD-12. **If TD-03 is decided as Option D (SQS), Option A below does not exist** — SQS has no job scheduler — and the choice collapses to Option B or Option C.

**Options:**

### Option A: BullMQ job scheduler on the existing queue
- Register a repeatable job with `queue.upsertJobScheduler('stale-upload-sweep', { every: N }, { name: 'sweep-stale-uploads' })` and let the worker's existing processor handle it, enumerating `draft` videos past the staleness threshold, calling `ListParts`/`AbortMultipartUpload` to reclaim storage, and writing `failed`.
- **Pros:** No new dependency and no second scheduling mechanism — the worker already owns a queue connection and a processor, so the sweeper is one more job name in a place the project already understands and tests. Both `every` (interval) and cron `pattern` forms are supported, so the cadence can be expressed as needed. Testable deterministically by enqueueing the job directly instead of waiting for a schedule — which matters, because a cron-triggered path is otherwise hard to exercise. Multi-instance safe by construction: the scheduler and the worker coordinate through Redis, so a second worker does not double-fire.
- **Cons:** Ties an operational housekeeping task to the queue's availability — if Redis is down, the sweeper stops too, though that is also true of the processing it is cleaning up after. A repeatable job is less visible than a cron entry to someone reading the codebase for scheduled work, and its cadence lives in configuration rather than in a decorator.

### Option B: `@nestjs/schedule` cron in the worker
- Add `@nestjs/schedule` (`v12.0.4`, peers `@nestjs/core|common ^11||^12`, compatible with the installed `@nestjs/core ^11`) to the worker module and annotate a service method with `@Cron(...)`.
- **Pros:** The scheduling is declared where the work is, in a decorator that is obvious to any NestJS reader, and cron expressions are familiar operational syntax. Well-documented, first-party NestJS, and independent of the queue — housekeeping continues even if Redis is unavailable. Straightforward to disable in the API by simply not importing the module.
- **Cons:** Adds a dependency and a second scheduling mechanism to a phase that already introduces two services, purely for one periodic task. In-process timers mean that with more than one worker instance every instance fires the sweep, so the job must be made idempotent or guarded with a distributed lock — re-introducing the coordination the queue already provides. Testing a `@Cron`-annotated method means invoking it directly anyway, so the decorator adds little testability.

### Option C: Lazy reconciliation on read, plus a manual script
- No scheduler at all: stale drafts are expired opportunistically when the owner reads the video or starts a new upload, and orphaned storage is reclaimed by a manual operator script.
- **Pros:** Zero infrastructure, zero dependencies, and no background process to operate or test. The expiry check runs only for videos someone actually asks about, so cost scales with activity rather than with a fixed interval. No distributed-coordination question exists.
- **Cons:** Orphaned multipart parts and stale `draft` rows for videos nobody revisits are never reclaimed, so storage cost grows unbounded — the specific leak TD-05's server-tracked session and the `AbortIncompleteMultipartUpload` lifecycle rule exist to prevent. The status a client sees depends on whether it happens to be the one that triggers the check, making the state machine's outcome observer-dependent and harder to reason about than a sweep. A manual script makes cleanup depend on human availability, which is the failure mode a background queue is supposed to remove.

**Recommendation:** **Option A (BullMQ job scheduler)** — it reuses a primitive the phase is already adopting (TD-03) instead of introducing a dependency and a second scheduling model, keeps every scheduled behaviour behind the one component that already owns background work, and is multi-instance safe without a lock. Option B is the reasonable choice if the project wants housekeeping to survive a queue outage; the cost is a dependency plus idempotency work. Option C is excluded by the requirement that abandoned uploads not leak storage indefinitely.

**Decision:** Option A

---

## TD-14: Testing Strategy for the Asynchronous Pipeline

**Scope:** Backend

**Capability:** Transversal — covers: "Serviço de processamento em segundo plano (filas)", "Serviço de armazenamento de arquivos (vídeos e thumbnails)", "Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance"

**Context:** Both `CLAUDE.md` files forbid mocking what real Compose infrastructure can exercise ("não simule o que dá para rodar de verdade"), and the brief repeats it. But the pipeline is asynchronous and involves an external binary, so the tests must be deterministic despite a queue, a worker, and FFmpeg. The decision is where the real/verifiable boundary sits; it determines the suite's runtime and how much of the failure surface is actually covered. Note the practical constraint this creates: because `npm test`'s `testRegex` matches both `*.spec.ts` and `*.integration-spec.ts`, the container-dependent integration tests are part of the default suite, so the Compose stack must be up for the full suite to pass — and per `nestjs-project/CLAUDE.md`, integration and e2e share one test database and must run with `--runInBand`. **If TD-03 is decided as Option D (SQS), the real queue is ElasticMQ and Option A's deterministic await changes**: SQS exposes no completion event, so the test boundary becomes bounded polling of the video row's status, and the "test with a real queue" claim weakens to "test with a documented SQS subset".

**Options:**

### Option A: Real Redis + real storage + real FFmpeg, with deterministic job awaiting
- `*.integration-spec.ts` connects to the Compose `redis` and `storage` services. The processor runs through a real BullMQ `Worker` attached to the queue, and the test awaits completion deterministically with `job.waitUntilFinished(queueEvents, ttl)` — after `await queueEvents.waitUntilReady()`, which the implementation requires so events are genuinely subscribed before polling for an already-finished job. Storage assertions are real `HeadObject`/`GetObject` calls against the actual object. FFmpeg runs for real against a small fixture clip the test generates itself (`ffmpeg -f lavfi`), so metadata extraction and thumbnail generation are genuinely exercised. The processor's own decision logic is separately unit-tested with mocked storage and mocked `spawn`. HTTP-level assertions live in `*.e2e-spec.ts`.
- **Pros:** Verifies precisely the parts most likely to be wrong and least likely to be caught by mocks: the BullMQ wiring and processor registration, the presigned-URL/key layout, the actual `ffprobe` JSON parsing, and the thumbnail object's existence and geometry. Satisfies the project's "test with real infra" rule without exception, so no reviewer has to accept a mocked pipeline. Awaiting `waitUntilFinished` makes the async path deterministic and fast — the test ends when the job ends, so it pays no fixed sleep. BullMQ's own source comments describe `waitUntilFinished` as primarily a testing convenience, which is exactly this use. A generated fixture keeps binary test assets out of the repository.
- **Cons:** Integration tests cannot run in parallel (already required) and are slower than unit tests, so the real-FFmpeg cases are the suite's slowest. The suite now depends on the queue and storage containers being up, so `npm test` without the full stack fails for reasons unrelated to the change under test. Real FFmpeg output varies by binary version, so assertions must target stable fields (duration within a tolerance, dimensions exact) rather than exact values.

### Option B: Real Redis + real storage, FFmpeg stubbed at the spawn boundary
- Everything real except the media binaries: the service that spawns `ffmpeg`/`ffprobe` is replaced with a test double returning canned metadata and writing a placeholder thumbnail, so no external process runs.
- **Pros:** Keeps the suite fast and hermetic with respect to the CPU-heavy part while still exercising the queue, the worker, the storage writes, and the database transitions — arguably the majority of the pipeline's integration risk. No FFmpeg version sensitivity, so assertions can be exact, and fixtures are trivial with no clip-generation step.
- **Cons:** Leaves the most failure-prone integration unverified: whether the argument vectors are correct, whether `ffprobe`'s JSON actually parses into the expected fields, and whether the produced file is a valid image. A misplaced `-ss` or a misread stream field would pass every test and fail on every real upload — exactly the outcome the project's mocking rule exists to prevent.

### Option C: Fully mocked pipeline (unit tests only)
- The queue is mocked or replaced with an in-memory double, storage is mocked, FFmpeg is mocked, and the processor is invoked directly as a plain method call. No container dependency.
- **Pros:** Fastest possible suite — everything in-process with no I/O, no Compose stack, and therefore runs anywhere including a bare checkout. Deterministic by construction, with no timeouts or container races.
- **Cons:** Contradicts the project's explicit testing policy and the brief's guidance. Verifies nothing about the parts that only exist at integration time: whether the queue is reachable with the required `maxRetriesPerRequest: null` worker options, whether the presigned URL is accepted by storage, whether multipart completion succeeds, or whether the worker's module graph even boots. It would leave the acceptance criteria untested in substance while showing green.

**Recommendation:** **Option A, scoped to a small number of high-value cases, alongside unit tests for the processor's logic** — the acceptance criteria of this phase are precisely "real queue, worker, and storage run under Compose", so the tests that prove it must use them. Option B's speed is worth having for the *breadth* of DB/queue-transition cases, but at least one integration test must run real FFmpeg on a generated clip — otherwise the metadata and thumbnail requirements are unverified. Option C is excluded by the project's testing policy.

**Decision:** Option A

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Repo-wide | Object Storage Runtime Image (S3-compatible) | Silo (`pgsty/silo`) — MinIO drop-in fork | _[pending]_ |
| TD-02 | Backend | Storage Endpoint Configuration & Object Key Layout | One bucket; internal + public endpoint clients | _[pending]_ |
| TD-03 | Backend | Video Processing Queue Technology | BullMQ on Redis (`@nestjs/bullmq`) | _[pending]_ |
| TD-04 | Cross-layer | Large-File Upload Protocol (10 GB) | Presigned multipart, direct to storage | _[pending]_ |
| TD-05 | Backend | Upload Session State & Resumability | Server-tracked session (parts in DB) | _[pending]_ |
| TD-06 | Cross-layer | Upload Completion Trigger | Explicit client completion callback (+ sweeper) | _[pending]_ |
| TD-07 | Backend | Video Worker Runtime & Process Topology | Dedicated entrypoint, restricted module graph | _[pending]_ |
| TD-08 | Backend | FFmpeg Provisioning & Invocation | apt package in worker image + direct `spawn` | _[pending]_ |
| TD-09 | Cross-layer | Streaming & Download Delivery | Presigned GET URLs minted on demand | _[pending]_ |
| TD-10 | Cross-layer | Playback & Download Authorization Policy | Owner-scoped in Fase 03; visibility in Fase 04 | _[pending]_ |
| TD-11 | Backend | Unique Public Video Identifier | Short random `public_id` via built-in `crypto` | _[pending]_ |
| TD-12 | Backend | Video Status Lifecycle & Failure Handling | Enum + automatic retries + stale-draft sweeper | _[pending]_ |
| TD-13 | Backend | Stale-Upload Reconciliation & Sweeper Scheduling | BullMQ job scheduler (`upsertJobScheduler`) | _[pending]_ |
| TD-14 | Backend | Testing Strategy for the Asynchronous Pipeline | Real Redis + storage + FFmpeg, `waitUntilFinished` | _[pending]_ |

## Dependencies Between Decisions

- **TD-01 → TD-02** — if the chosen image does not accept `MINIO_*`-style root credentials, the container's own credential variables change; the application-side key names in TD-02 are unaffected.
- **TD-03 → TD-12, TD-13, TD-14** — the queue supplies the retry/backoff primitives (TD-12), the job scheduler (TD-13) and the deterministic `waitUntilFinished` await (TD-14). Deciding TD-03 as **Option D (SQS)** invalidates the second and third of these: TD-13's Option A ceases to exist and TD-14's await becomes status polling, with processor idempotency (at-least-once delivery) folded into TD-12.
- **TD-04 → TD-05, TD-06, TD-02** — direct-to-storage uploads create the need for server-tracked session state, a completion signal, and a client-reachable signing endpoint.
- **TD-05 → TD-06, TD-12, TD-13** — the persisted part rows are what completion cross-checks against and what the sweeper expires.
- **TD-06 → TD-12** — the completion trigger owns the `draft → processing` transition that the status machine's first edge depends on.
- **TD-07 → TD-08** — which image the FFmpeg binaries must land in follows from the worker topology.
- **TD-08 → TD-14** — whether FFmpeg runs for real in tests depends on how it is provisioned.
- **TD-09 ↔ TD-10** — the delivery mechanism (presigned URL) is also the authorization boundary; the two must be decided together.
- **TD-11 → TD-02, TD-09** — object key prefixes and the playback URL both embed the public identifier.
- **TD-13 → TD-12** — the sweeper is the mechanism that realises the stale-draft edge of the status machine.
- **TD-12 → TD-14** — the failure policy determines which transitions the tests must assert.

## Verification Log

Every externally-checkable claim in this document, with how it was established on 2026-12-13. Sources are the official documentation for each library (via `context7`), the npm registry, the AWS S3 documentation, and direct probes of the container registries.

| Claim | Source |
|---|---|
| `minio/minio`, `minio/mc` removed from Docker Hub | `docker manifest inspect` → `denied: requested access to the resource is denied`; Hub v2 API → `object not found`. Distinct from the `toomanyrequests` rate-limit error returned for `postgres:17` and `redis:7-alpine`, which do exist — the two were re-probed to confirm the signature difference. |
| `bitnami/minio` frozen, not a live option | Hub v2 API: `status: active`, `last_updated: 2025-09-19`; tag API for `latest` → `404: tag not found`. |
| `quay.io/minio/minio` unreliable | `docker manifest inspect` for `:latest` and two probe tags → `no such manifest`; Quay API → `Requires authentication`. |
| `pgsty/silo` active, drop-in, AGPL-3.0 | Hub v2 API (`status: active`, ~7.77M pulls, `last_updated: 2026-12-07`); project site `silo.pgsty.com` (identical S3 API, `MINIO_*` vars, `minio_*` metrics, `x-minio-*` headers, on-disk format; `mcli`/`mc`; ports 9000/9001); adoption by Apache Paimon and Pekko S3 connectors as the MinIO test-image replacement. |
| `rustfs/rustfs` and `chrislusf/seaweedfs` active alternatives | Hub v2 API: ~33.0M pulls (`2026-11-26`) and ~54.7M pulls (`2026-12-13`), both `active`; licenses and topology from project documentation and community comparison. |
| CVE-2025-62506 | NVD + GitHub Security Advisory GHSA-jjjj-jwhf-8rgr: CVSS 8.1, privilege escalation via session-policy bypass in service accounts/STS, affects MinIO before `RELEASE.2025-10-15T17-29-55Z`, which contains the fix; NVD status *Deferred*. |
| `bullmq@6.7.14` peers/engines | `npm view`: peers `pg >=8`, `redis >=5`, `ioredis >=5`, `bullmq-otel >=2`; `engines: node >=14.18`. |
| `@nestjs/bullmq@12.0.2` compatibility | `npm view`: peers `bullmq ^3||^4||^5||^6`, `@nestjs/core|common ^10||^11||^12` — satisfied by the installed `@nestjs/* ^11` and `bullmq 6.7.14`. |
| `ioredis@6.1.1`, `@aws-sdk/*@3.1189.0`, `@nestjs/schedule@12.0.4` | `npm view` (engines `node >=20` for the AWS SDK; ioredis `node >=20`; scheduler peers `^11||^12`). |
| BullMQ Redis floor / Postgres floor | BullMQ docs via `context7`: Redis 6.2+ (or Valkey/Dragonfly); PostgreSQL 13+ (`MINIMUM_POSTGRES_VERSION = 13`), `pg` as a lazy optional peer, `UnsupportedPostgresVersionError` below the floor. |
| BullMQ retry, stalled-job and worker-connection semantics | BullMQ docs/source via `context7`: `attempts` default 1, exponential backoff with jitter; stalled checker default `stalledInterval` 30 000 ms calling `moveStalledJobsToWait()`; `maxRetriesPerRequest` forced to `null` for blocking connections with a warning if overridden. |
| BullMQ PostgreSQL throughput and blocking-wait mechanism | BullMQ PostgreSQL backend docs via `context7`: processing ~11 000 jobs/s (concurrency 8–32) vs Redis ~18 000 on the same machine, sequential `add()` ~7 000 vs ~7 500, summarised as "~1.5–2× fewer jobs/s"; blocking wait via `LISTEN`/`NOTIFY` with one dedicated long-lived connection per worker; relevant knob `max_connections`. |
| `job.waitUntilFinished(queueEvents, ttl)` semantics | BullMQ source via `context7`: awaits `queue.waitUntilReady()`, requires `queueEvents.waitUntilReady()` before the already-finished poll, registers `completed:<jobId>`/`failed:<jobId>` listeners; described as primarily a testing convenience. |
| `queue.upsertJobScheduler(id, repeatOpts, jobTemplate)` | BullMQ API docs via `context7`: supports `every` (ms) and cron `pattern`, job template with `name`/`data`/`opts`; upserting an existing id updates it. |
| `@Processor` / `WorkerHost` contract | `@nestjs/bull` docs via `context7`: the decorated class must extend `WorkerHost` and implement `process(job, token?)`, otherwise `InvalidProcessorClassError` at registration; `BullModule.forRootAsync` with injected `ConfigService`. |
| S3 presigner behaviour | `@aws-sdk/s3-request-presigner` source via `context7`: sets `x-amz-content-sha256: UNSIGNED-PAYLOAD` and treats `content-type` as unsignable; the multipart helper notes that a missing `ETag` implies missing bucket CORS config for the `ETag` header. |
| S3 multipart limits and presign expiry | AWS S3 documentation: 10 000 parts max (1–10 000), 5 MiB–5 GiB per part with the floor not applying to the last part, multipart recommended from 100 MB; SigV4 presigned URL maximum 7 days, shorter when the signing credentials are temporary. |
| `nanoid` engines vs the project's Node version | `npm view`: `nanoid@6.0.2` → `node ^22 \|\| ^24 \|\| >=26`; `nanoid@5.1.16` → `node ^18 \|\| >=20`. The project image is `FROM node:25.6.0-slim` (`nestjs-project/Dockerfile.dev`), which Node 25 falls outside v6's range for. |
| SQS quotas | AWS "Amazon SQS message quotas": max message size **1,048,576 bytes (1 MiB)**, max per-message delay 15 minutes, visibility timeout default 30 s / max 12 hours, retention default 4 days / max 14 days (1,209,600 s), 10 messages per batch, 10 message attributes; standard queues near-unlimited throughput. |
| ElasticMQ feature coverage and Docker usage | Project README (`softwaremill/elasticmq`): implements **"a subset of the SQS query (REST) interface"**; FIFO (`fifo = true`), DLQ (`max-receive-count` 1–1000), delay, `default-visibility-timeout`, `receive-message-wait`, retention, and 1 MiB `MaximumMessageSize` in strict mode; at-least-once delivery ("a message is delivered twice") so clients must be idempotent; `softwaremill/elasticmq-native` serves `:9324`, exposes `/health`, and is built on a distroless base with no shell. |
| SQS client library compatibility | `npm view`: `@aws-sdk/client-sqs@3.1189.0` (`node >=20`); `@ssut/nestjs-sqs@3.0.1` (peers `@nestjs/common|core ^6.10.11–^11`, `@aws-sdk/client-sqs ^3.600.0`); `sqs-consumer@15.0.5` (`node >=22`, peer `@aws-sdk/client-sqs ^3.1148.0`) — all satisfied by the installed `@nestjs/* ^11` and Node 25. |
| `elasticmq` / `localstack` emulator image availability | Docker Hub API (`2026-12-13`): `softwaremill/elasticmq-native` ~41.4M pulls (`last_updated: 2026-11-08`), `localstack/localstack` ~665M pulls (`last_updated: 2026-12-12`), both `status: active`. |
| Project conventions referenced | `nestjs-project/package.json` (`@nestjs/* ^11`, `pg ^8.20`, TypeORM `^0.3.28`, Jest 30, `testRegex` covering `spec` + `integration-spec`, `--runInBand` for integration), `src/config/env.validation.ts` (Joi schema), `src/config/database.config.ts` (`registerAs`), `src/channels/nickname.util.ts` + `src/auth/auth.service.ts` (`crypto.randomBytes`/`randomUUID`), `@PrimaryGeneratedColumn('uuid')` in `User`/`Channel`/`RefreshToken`/`VerificationToken`, `docs/diagrams/software-arch.mermaid` ("Message Queue (TBD)", separate "Video Worker (FFmpeg)"), both `CLAUDE.md` files. |
