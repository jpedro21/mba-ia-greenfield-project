---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-11-16T01:18:38-0300"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-13T13:09:26-0300"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-11-16T01:18:38-0300"
  docs/phases/phase-01-configuracao-base/context.md: "2026-11-16T01:18:38-0300"
  docs/phases/phase-02-auth/context.md: "2026-11-16T01:18:38-0300"
  docs/phases/phase-02-auth-frontend/context.md: "2026-11-16T01:18:38-0300"
  .claude/skills/testing-guide-nestjs-project/SKILL.md: "2026-11-16T01:18:38-0300"
---

# phase-03-videos — Context

## Scope

**Phase name:** Upload e Processamento de Vídeos

**Capabilities** (literal, `docs/project-plan.md`):

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** _Not specified._

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** No subproject paths (`nestjs-project`, `next-frontend`) are explicitly named in this phase block; the phase text references the storage service, background queue processing, and upload/streaming/download capabilities without naming a subproject.

**Deferred subprojects:** _None._

**Sequencing notes:** `> Depende de: Fase 01, Fase 02`

**Neighbors (for boundary detection only):**

- **Phase 2:** Cadastro, Login e Gerenciamento de Conta (`> Depende de: Fase 01`).
- **Phase 4:** Gerenciamento de Vídeos e Canal (`> Depende de: Fase 02, Fase 03`).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | phase | Repo-wide | Object Storage Runtime Image (S3-compatible) | decided | A | — |
| phase-03-videos/TD-02 | phase | Backend | Storage Endpoint Configuration & Object Key Layout | decided | A | — |
| phase-03-videos/TD-03 | phase | Backend | Video Processing Queue Technology | decided | A | — |
| phase-03-videos/TD-04 | phase | Cross-layer | Large-File Upload Protocol (10 GB) | decided | A | — |
| phase-03-videos/TD-05 | phase | Backend | Upload Session State & Resumability | decided | A | — |
| phase-03-videos/TD-06 | phase | Cross-layer | Upload Completion Trigger | decided | A | — |
| phase-03-videos/TD-07 | phase | Backend | Video Worker Runtime & Process Topology | decided | A | — |
| phase-03-videos/TD-08 | phase | Backend | FFmpeg Provisioning & Invocation | decided | A | — |
| phase-03-videos/TD-09 | phase | Cross-layer | Streaming & Download Delivery | decided | A | — |
| phase-03-videos/TD-10 | phase | Cross-layer | Playback & Download Authorization Policy | decided | A | — |
| phase-03-videos/TD-11 | phase | Backend | Unique Public Video Identifier | decided | A | — |
| phase-03-videos/TD-12 | phase | Backend | Video Status Lifecycle & Failure Handling | decided | A | — |
| phase-03-videos/TD-13 | phase | Backend | Stale-Upload Reconciliation & Sweeper Scheduling | decided | A | — |
| phase-03-videos/TD-14 | phase | Backend | Testing Strategy for the Asynchronous Pipeline | decided | A | — |

_Source files:_

- phase-03-videos — `docs/decisions/technical-decisions-phase-03-videos.md` (scope_type: phase, related_phases: [3])

## Capability Coverage

| Capability (from project-plan.md) | Covered by |
|-----------------------------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-01, phase-03-videos/TD-02, phase-03-videos/TD-14 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-03, phase-03-videos/TD-07, phase-03-videos/TD-14 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-04, phase-03-videos/TD-05, phase-03-videos/TD-12, phase-03-videos/TD-13, phase-03-videos/TD-14 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-05, phase-03-videos/TD-06, phase-03-videos/TD-12, phase-03-videos/TD-13 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-03, phase-03-videos/TD-06, phase-03-videos/TD-08, phase-03-videos/TD-12 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-03, phase-03-videos/TD-08, phase-03-videos/TD-12 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-11 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-09, phase-03-videos/TD-10 |
| Download do vídeo pelo usuário | phase-03-videos/TD-09, phase-03-videos/TD-10 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** **Option A (Silo)** — it is the only option that keeps the brief's MinIO semantics exactly while remaining a plain pull from Docker Hub, so both the "MinIO locally, swap for S3 in production" story and a self-contained `docker compose up` survive. The AGPL-3.0 license is the real cost and should be accepted deliberately: the service runs as an isolated container and no MinIO-derived code is linked or redistributed by the application, but a strongly-copyleft dependency is a posture worth choosing rather than drifting into. **Choose Option B if permissive licensing or non-fork provenance outweighs config fidelity** — the application code impact of switching is confined to `compose.yaml` plus the env keys in TD-02, since all four speak S3. Option C is over-built for this phase; Option D trades a login step for a marginally more authentic binary.
**Libraries:** —

### phase-03-videos/TD-02

**Recommendation:** **Option A (one bucket, two clients)** — it is the only option that works in the project's mandated Docker topology, where browsers and containers cannot share a hostname for storage. A single bucket with prefixes avoids premature separation while still allowing per-channel organisation and the incomplete-multipart lifecycle rule. Options B and C require a DNS arrangement that does not exist locally, which would turn the acceptance criterion "storage subindo via docker compose" into something that only works in production. Note the dependency: if TD-01 chooses an image whose credentials variables are not `MINIO_*`-compatible, the key *names* stay as listed but the container's own root-credential variables change with it.
**Libraries:** —

### phase-03-videos/TD-03

**Recommendation:** **Option A (BullMQ on Redis)** — it is the option whose job semantics map most directly onto requirements already written down: `attempts` and exponential backoff for transient FFmpeg/storage failures (TD-12), 30-second stalled-job recovery for a worker killed mid-transcode, a job scheduler for the sweep (TD-13), and completion events the tests can await deterministically (TD-14 via `waitUntilFinished`). The NestJS integration is native rather than hand-rolled, both peer ranges are already satisfied by the installed `@nestjs/* ^11` and `pg@^8.20`, and adding one small Redis container is the smallest infrastructure delta that still satisfies "o serviço de fila sobe no Compose". **Option D is the strongest challenger, and it is the right choice if the project wants the AWS-managed direction**: it generalises the storage pattern the brief itself endorses (emulator in Compose, managed service in production) and removes the last stateful service from the project's operational surface. Its cost is real and falls mostly downstream — TD-13 and TD-14 would have to be re-decided, and the processor would hand-build backoff, idempotency, and visibility heartbeating — so it should be chosen deliberately rather than by analogy to the storage decision. Option B is attractive operationally but loses precisely on the phase's defining constraint — keeping processing load off the request path's database — and leaves the queue invisible in the Compose topology; it remains the better answer if a second stateful service is unacceptable, and BullMQ's PostgreSQL backend makes that a configuration change rather than a rewrite. Option C would require reimplementing in `nestjs-project/` what Option A provides as library behaviour.
**Libraries:** —

### phase-03-videos/TD-04

**Recommendation:** **Option A (presigned multipart direct-to-storage)** — it is the only option that satisfies the 10 GB requirement and the "sem impacto na performance" requirement with the same mechanism. Option B is disqualified by the phase's own anti-criterion. Option C solves resumability well but pays for it with a fourth service and a protocol lock-in that the S3 multipart API already covers, so its benefit over Option A is marginal relative to its cost. The client-side complexity of Option A is real but is the frontend's share of a `Cross-layer` contract that has to be written down once anyway.
**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** **Option A (server-tracked session)** — the plan explicitly calls out resuming after a connection failure as an attention point, and only a server-side record delivers that across a reload. The extra table and per-part writes are a small price against an upload path still entirely free of video bytes, and the same table makes orphan cleanup and TD-12's failure transitions implementable. Option B fails on resumability; Option C buys a better client SDK story at the cost of an STS credential-issuance flow this project does not otherwise need.
**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** **Option A (explicit client completion callback) as the primary trigger, with Option C's sweeper present as a safety net (see TD-13)** — Option A gives a single synchronous, authorization-checked, testable point where the object is finalized, the status advances, and the job is published, which is the shape TD-14's tests want. Option B's advantage — not trusting the client — is worth less than it appears, because the API must verify against storage at completion regardless. Option C is genuinely needed, but for abandoned and crashed uploads: as a complement, not as the path every normal upload takes.
**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** **Option A (dedicated entrypoint over a restricted module graph)** — it is the only option that gives the worker its own container, its own failure domain, and its own resource profile while still sharing entities, repositories, and the processor class with the API. Option C is disqualified by the acceptance criteria. Option B's "nothing to sync" advantage is precisely the coupling the project's Working Principles warn against — a worker should own its dependencies, not inherit the API's.
**Libraries:** —

### phase-03-videos/TD-08

**Recommendation:** **Option A (apt-installed binaries in a worker-specific image, direct `spawn`)** — the project's base image is already Debian-based with apt available, so Option B's central argument ("static binaries avoid an OS package") inverts here: the apt package is the *more* reproducible choice because nothing is fetched at install time and no 2023-era platform package pins the runtime path. Option A also gives the processor direct visibility into exit codes and stderr, which both the failure policy and the tests depend on. Option C is ruled out on maintenance grounds — taking a dependency whose own npm metadata declares it unsupported is not a trade-off worth making for a more declarative API over two commands.
**Libraries:** —

### phase-03-videos/TD-09

**Recommendation:** **Option A (presigned GET URLs minted on demand)** — it delegates the hard part (correct byte-range semantics for seeking) to the component that already implements it, keeps the API out of the byte path, and unifies streaming and download behind one operation. Option C's simplicity is not worth losing revocation, which Fase 04's visibility rules require. Option B is the right choice only if storage must remain unreachable from clients, at the cost of running all video traffic through the API — the same cost TD-04 rejects for uploads.
**Libraries:** —

### phase-03-videos/TD-10

**Recommendation:** **Option A (owner-scoped in Fase 03)** — it is the smallest policy that is correct for the domain as it exists: with no publish flow in this phase, there is no published video to expose, so opening playback would grant access that no requirement asks for yet. It also avoids this document deciding Fase 04's scope, which the pipeline assigns to that phase. The acceptance criterion "streaming funcionando" is satisfied by an owner-scoped ranged fetch. **If the evaluation expects anonymous playback to be demonstrable in this phase, Option B is the intended alternative** — it costs one migration column and one service-level check, and the frontend's behaviour (always obtain the URL from the API, never embed a raw storage URL) is identical under both.
**Libraries:** —

### phase-03-videos/TD-11

**Recommendation:** **Option A (built-in `crypto`, `base64url`)** — it delivers everything the short-id options promise while adding no dependency and therefore no exposure to the Node-25 `engines` mismatch that currently affects nanoid v6. The generator is three lines over an API the project already uses in two modules, which makes it easier to review than a new package. Option C would work but leaks internal identifiers and produces unnecessarily long URLs; Option D's readability cost was already paid once in this project and is aggravated by the draft-time naming problem. **If nanoid is preferred, pin `5.1.16`** rather than downgrading nothing and shipping an engine warning.
**Libraries:** —

### phase-03-videos/TD-12

**Recommendation:** **Option A (single enum with automatic retries plus a stale-draft sweeper)** — the two mechanisms map exactly onto the two failure classes the requirements describe, and automatic retries are the correct default for a pipeline dominated by large-file I/O and external process failures. Option B's determinism is appealing for testing but converts ordinary transient noise into permanent failures for uploads that are expensive to repeat. Option C buys diagnostic history that BullMQ already stores, at the cost of a second source of truth for the same state.
**Libraries:** —

### phase-03-videos/TD-13

**Recommendation:** **Option A (BullMQ job scheduler)** — it reuses a primitive the phase is already adopting (TD-03) instead of introducing a dependency and a second scheduling model, keeps every scheduled behaviour behind the one component that already owns background work, and is multi-instance safe without a lock. Option B is the reasonable choice if the project wants housekeeping to survive a queue outage; the cost is a dependency plus idempotency work. Option C is excluded by the requirement that abandoned uploads not leak storage indefinitely.
**Libraries:** —

### phase-03-videos/TD-14

**Recommendation:** **Option A, scoped to a small number of high-value cases, alongside unit tests for the processor's logic** — the acceptance criteria of this phase are precisely "real queue, worker, and storage run under Compose", so the tests that prove it must use them. Option B's speed is worth having for the *breadth* of DB/queue-transition cases, but at least one integration test must run real FFmpeg on a generated clip — otherwise the metadata and thumbnail requirements are unverified. Option C is excluded by the project's testing policy.
**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — Official, core-team-maintained, guaranteed NestJS 11 compatibility. The `registerAs()` factory pattern solves the TypeORM CLI sharing problem: the factory function can be imported as a plain function by `data-source.ts` while also serving as a DI injection token inside NestJS. Building a custom module recreates solved functionality; third-party packages carry maintenance risk.
**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — First-class integration with `@nestjs/config` via `validationSchema`, requiring zero custom wiring. Handles string-to-number coercion natively. Using a different tool for env validation vs. request validation is reasonable — env config is validated once at startup, DTOs are validated per-request. Zod is elegant but adds a third validation paradigm to the project.
**Libraries:** `joi@^17.x`

### phase-01-configuracao-base/TD-03

**Recommendation:** Option B (Namespaced/grouped with registerAs) — The project roadmap explicitly calls for auth, email, and storage in upcoming phases. Namespaced configs provide clear file boundaries per domain, typed injection via `ConfigType<typeof databaseConfig>`, and natural scalability. The `registerAs()` factory is dual-purpose: DI token inside NestJS and plain importable function for `data-source.ts`. Initial files for Phase 01: `src/config/database.config.ts`, `src/config/app.config.ts`.
**Libraries:** —

### phase-01-configuracao-base/TD-04

**Recommendation:** Option A (Shared registerAs factory) — Natural outcome of choosing `@nestjs/config` with `registerAs`. The factory is already callable by design. `data-source.ts` imports it, calls `dotenv.config()`, then calls the factory. Zero duplication, minimal code, no extra abstraction.
**Libraries:** `dotenv` (transitive via `@nestjs/config`)

### phase-02-auth/TD-01

**Recommendation:** Argon2id — For a greenfield project in 2026, Argon2id is the OWASP-recommended choice. The native build dependency is a one-time Docker setup cost. The project has no legacy constraints favoring bcrypt. OWASP minimum: 19MiB memory, 2 iterations.
**Libraries:** `argon2@^0.41.x`

### phase-02-auth/TD-02

**Recommendation:** Option A (@nestjs/passport) — The project plan includes only email/password auth for now, but the plugin architecture costs little and future phases may add social login. Aligns with official NestJS docs, making onboarding and maintenance easier.
**Note:** Decision deliberately diverged from the Recommendation during implementation — custom guards were preferred over `@nestjs/passport` to keep the dependency surface smaller; social login is not on the near-term roadmap, so the plugin-architecture benefit did not justify the extra abstraction layer.
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-03

**Recommendation:** Option A (Refresh Token Rotation) — Provides the strongest security model with automatic theft detection. The DB write overhead is acceptable for a video platform (auth refresh is infrequent vs. video operations). PostgreSQL is already in the stack, so no new infrastructure needed. Race conditions can be mitigated with a short grace period for the old token.
**Libraries:** —

### phase-02-auth/TD-04

**Recommendation:** Option B (Random Opaque Tokens in DB) — Revocability is important: when a user requests a new password reset, previous tokens should be invalidated. The DB table is trivial to implement, and the tokens table can also serve future needs (e.g., API keys). Keeps email tokens decoupled from the JWT auth system.
**Libraries:** —

### phase-02-auth/TD-05

**Recommendation:** Option A (@nestjs-modules/mailer) — Best NestJS integration with minimal boilerplate. Supports SMTP (matching the architecture diagram), works with MailHog/Mailpit for local development without external dependencies, and scales to any SMTP provider in production. Template engine support (Handlebars) simplifies email formatting. No vendor lock-in.
**Libraries:** `@nestjs-modules/mailer@^2.x`, `handlebars@^4.x`

### phase-02-auth/TD-06

**Recommendation:** Option A (class-validator + class-transformer) — This is a backend-only project (no shared schemas with frontend), so Zod's single-source-of-truth advantage is less impactful. class-validator is the documented NestJS approach, and the project already uses decorators extensively (TypeORM entities, NestJS DI). Fewer integration surprises with NestJS 11.
**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — Provides machine-readable error codes that the Next.js frontend can switch on, without the overhead of RFC 9457's URI-based type system. The project is single-consumer (first-party frontend), so a simple `{ statusCode, error, message }` format with domain codes balances clarity and simplicity. The custom filter cost is low — two small files.
**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Option A (@nestjs/throttler) — Native NestJS integration is decisive: the guard system allows scoping rate limiting to `AuthModule` only via module-level `APP_GUARD`, with `@SkipThrottle()` for exemptions. The project is single-instance with no distributed requirements, so in-memory storage is sufficient. Using express-rate-limit would bypass NestJS's DI and guard lifecycle for no clear benefit.
**Libraries:** `@nestjs/throttler@^6.x`

### phase-02-auth/TD-09

**Recommendation:** Option B (Opaque) — Since DB lookup is mandatory (TD-03), JWT signature adds no security value. Opaque tokens are shorter, leak no data, and are simpler to generate.
**Note:** Decision deliberately diverged from the Recommendation — JWT was kept to reuse the access-token signing/verification infrastructure (`@nestjs/jwt`), trading token size and base64-readability for a single token format across the codebase.
**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-10

**Recommendation:** Option A — The platform is a video sharing service with URL-based channel handles. A strict `[a-z0-9_]` allowlist is the simplest and most portable choice: no extra dependencies, no edge cases around hyphen positioning, and the `user_<random>` fallback provides a valid handle even for extreme email prefixes. Hyphens can always be added in a future iteration if user feedback justifies it.
**Libraries:** —

### phase-02-auth-frontend/TD-01

**Recommendation:** Three reasons. (1) **Architectural fit.** The strict-BFF model in `next-frontend-config-base/TD-03` already nominates the Route Handler as the only NestJS caller; cookie-based sessions are the natural match, and Auth.js's framework adds layers between the BFF and the cookie that buy nothing because the backend is the auth authority — Auth.js's value (DB adapters, OAuth providers, magic-link, `getServerSession` helpers) is mostly unused in this configuration. (2) **Smaller blast radius.** A ~50-LOC session helper is grep-friendly, debuggable, and test-friendly via the existing MSW+BFF integration test pattern; a misconfigured Auth.js callback is a longer fault-isolation loop. (3) **Compatibility with Next.js 16 / React 19.** Built-in `next/headers` `cookies()` is the canonical primitive both runtimes already use; Auth.js v5 versions track Next.js majors with a lag, adding compatibility risk that Option A does not have. Option C is rejected as unsafe (`localStorage` for refresh tokens) and architecturally regressive (loses RSC personalization).
**Libraries:** —

### phase-02-auth-frontend/TD-02

**Recommendation:** Three reasons. (1) **Defense in depth on the cookie content** — `httpOnly` blocks JS, encryption blocks accidental log/proxy inspection; the marginal cost is one ~3KB dep. (2) **Single cookie to manage** simplifies logout (one `session.destroy()` call) and avoids the orphan-cookie failure mode of Option A. (3) **Room to carry minimal user metadata** (`userId`, `email`, `channelSlug`) lets `app/layout.tsx` RSC render the authenticated chrome (avatar, channel name) without a per-render `/auth/me` round-trip — Phase 04+ gains compound here. Option A is a viable downgrade if the team rejects `iron-session` for any reason; the migration A→B (or B→A) is a one-Route-Handler refactor with no test changes downstream because the BFF interface is unchanged. Option C is rejected: it solves a problem (server-side revocation) the project does not have at the cost of infrastructure the project does not own.
**Libraries:** iron-session

### phase-02-auth-frontend/TD-03

**Recommendation:** The single-flight detail is non-trivial and goes in the helper from day one — tested by MSW with a "two concurrent intercepted upstream calls; one refresh expected" assertion. Option B's client-driven pattern is rejected because it doesn't replace Option A (RSC still needs server-side refresh) — adopting B means doing both. Option C's pre-emptive timer is rejected because the failure modes (multiple tabs, sleep/wake) outweigh the latency saving and force a `"use client"` shell near the root.
**Libraries:** —

### phase-02-auth-frontend/TD-04

**Recommendation:** Three reasons. (1) **Decoupled from TD-05** — works with Route Handlers OR Server Actions; the form code does not change if TD-05 is revisited later. (2) **Aligned with shadcn's canonical form primitive** — the project already commits to `radix-nova` shadcn (`components.json`); `npx shadcn@latest add form` produces react-hook-form wrappers; choosing react-hook-form means using the supported primitive instead of hand-rolling around it. (3) **Zod-first developer ergonomics match the rest of the FE foundation** — `next-frontend-config-base/TD-01` chose Zod 4 for env; the same schemas-as-source-of-truth pattern carries to forms with zero new validator paradigm. Option B is rejected for impedance with shadcn's primitive and for over-investing in progressive-enhancement that the strict-BFF model does not require. Option C is rejected for the per-field boilerplate and the loss of client-side feedback on a project that values quick, type-safe form iteration.
**Libraries:** react-hook-form, @hookform/resolvers

### phase-02-auth-frontend/TD-05

**Recommendation:** Three reasons. (1) **Strict-BFF alignment.** `next-frontend-config-base/TD-03` named Route Handlers as the BFF surface; Option A keeps every mutation visible under `app/api/**`. (2) **Test scaffold already exists** — `next-frontend/CLAUDE.md` § Testing and `next-frontend-msw-foundation` were authored for Route-Handlers-as-functions; Option A reuses them with zero invention. (3) **Single mutation surface** — Phase 02 sets the precedent for Phases 03–07; uniformity beats per-mutation idiom-picking when the cost of inconsistency compounds (Option C). Option B has real ergonomic appeal for the simplest forms but fragments the BFF surface and forces test-pattern reinvention; if the team later wants progressive enhancement for specific forms, the migration A→B is per-form and doesn't require touching unrelated routes — A is the safer default and the cheaper baseline.
**Libraries:** —

### phase-02-auth-frontend/TD-06

**Recommendation:** Two reinforcing reasons. (1) **No first-render flicker, no round-trip** — the session is delivered in the same response as the page HTML; the Client Provider hydrates with the correct initial state; users never see "Login" briefly turn into their avatar. (2) **No new BFF endpoint** — the cookie is the source of truth, RSC reads it, the Provider broadcasts it; the BFF surface stays minimal. The `router.refresh()` requirement after mid-session mutations is a small price (one line in the relevant mutation handler) for the structural benefits. Option B is rejected for the double-read-and-flicker; Option C is dominated by Option B and rejected.
**Libraries:** —

### phase-02-auth-frontend/TD-07

**Recommendation:** Three reasons. (1) **First-paint-correct** — the user sees the right outcome on the first paint, no skeleton, no flicker. (2) **Single integration pattern across both flows** — confirmation is RSC-only; reset is RSC + Client form (TD-04, TD-05 patterns reused) — both share the "RSC owns the token, Client Component owns the input" split. (3) **Email-prefetch behavior** is solved at the backend's idempotent-confirmation level (a small note for `/plan-build` to confirm; not a separate TD). Option B's Route-Handler-as-link-target adds redirects for no clean gain. Option C is dominated.
**Libraries:** —

### openapi-docs-nestjs/TD-01

**Recommendation:** Option A (`@nestjs/swagger`) — é a única opção que preserva as decisões anteriores (`class-validator` em TD-06 de phase-02-auth) sem re-platform; o CLI plugin com `classValidatorShim: true` aproveita os decoradores `class-validator` existentes para inferir schemas, mantendo o boilerplate baixo. Nestia tem mérito técnico real mas o custo de migração do stack de validação inviabiliza-a sem uma decisão upstream de supersede de TD-06. Manual authoring é descartado.
**Libraries:** @nestjs/swagger
**Revisions:**
- 2026-05-12 — Esclarece que o CLI plugin (`classValidatorShim: true`) cobre apenas inferência de schemas de DTOs a partir de `class-validator`; documentação de operações, respostas tipadas por status code, contratos de erro (alinhados ao envelope de phase-02-auth/TD-07) e exemplos exigem decoradores explícitos (`@ApiOperation`, `@ApiResponse`, `@ApiBody`, `@ApiParam`, `@ApiQuery`, `@ApiExtraModels`). _Rationale:_ openapi.json gerado pelo bootstrap atual está genérico — sem detalhes de parâmetros, schemas de retorno por status, nem contratos de erro — porque a base instalada se apoiou só na introspecção automática. Esta revisão fixa que enriquecimento via decoradores explícitos faz parte da Option A escolhida, não é trabalho fora do escopo do TD.

### openapi-docs-nestjs/TD-02

**Recommendation:** Option C (Ambos) — o custo marginal sobre Option A é apenas um npm script (~15 linhas) e o benefício é uma fundação correta para futura integração FE (codegen offline) sem perder a UI interativa que dev/QA usam. Option B sozinho pune a experiência de desenvolvimento em dev/local; Option A sozinho compromete o pipeline de codegen futuro. Combinar é dominante.
**Libraries:** —

### openapi-docs-nestjs/TD-03

**Recommendation:** Option B (Apenas em dev/staging) — alinha com a postura defensiva já estabelecida em phase 02 e não compromete consumidores legítimos (o `openapi.json` commitado em TD-02 cumpre o papel de "spec consultável fora da UI"). Re-abrir como Option A ou C é trivial no futuro se um caso de uso de API pública aparecer.
**Libraries:** —

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs` factories — one file per domain in `src/config/`. _(from phase 01)_
- Env variables are validated by Joi in `src/config/env.validation.ts` via `ConfigModule.forRoot({ validationSchema, ... })`. _(from phase 01)_
- Config injected via `ConfigType<typeof xxxConfig>` and `@Inject(xxxConfig.KEY)`; factory importable as a plain function (non-DI). _(from phase 01)_
- `data-source.ts` loads `.env` via `import 'dotenv/config'` at the top, then imports `databaseConfig`, calls it as a plain function. _(from phase 01)_
- DB connection params (host, port, etc.) come from a single `databaseConfig` factory — never duplicated across modules. _(from phase 01)_
- `TypeOrmModule.forRootAsync` with `imports: [ConfigModule]`, `inject: [databaseConfig.KEY]`, `autoLoadEntities: true`. _(from phase 01)_

## Inherited Deferred Capabilities

| Capability | Status | Origin phase | Rationale |
|-----------|--------|--------------|-----------|
| Telas de frontend | deferred | phase-01-configuracao-base | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| Telas de cadastro, login, confirmação de conta e recuperação de senha | deferred | phase-02-auth | `next-frontend/` is not initialized in this phase; UI surfaces start in a later phase. |
| "Confirmação de conta via e-mail com link de ativação" | deferred | phase-02-auth-frontend | deferred_to_next_phase — UI landing screen de-scoped 2026-05-14; FE confirmation flow (TD-07) picked up by a future phase. BE side unchanged in `phase-02-auth`. |
| "Logout" | deferred | phase-02-auth-frontend | deferred_to_next_phase — logout button lives inside authenticated chrome (typically Phase 04). Phase 02 still implements POST `/api/auth/logout` (BFF route handler + `session.destroy()`) so the contract is ready when the chrome lands. |
| "Recuperação de senha (destination screen / set-new-password)" | deferred | phase-02-auth-frontend | deferred_to_next_phase — `/forgot-password` ships this phase sending the e-mail; the reset-password destination screen is absent from Figma → link destination remains a 404 until a later phase delivers the screen via `/screen-inventory` extension run. Documented as a known gap. |
| "Telas de cadastro, login, confirmação de conta e recuperação de senha" | deferred | phase-02-auth-frontend | a tela de confirmação da conta não será implementada nesta fase corrente, será adiada — the umbrella bullet's full coverage requires the confirmação and reset-password destination screens; both are deferred per Non-UI rows above. The 3 ship-this-phase telas (signup, login, forgot-password) are inventoried and covered by their own verbs; the umbrella bullet itself is deferred to the phase that lands the missing screens. |

## UI Inventory

_Frontend-runtime only — no screen inventory needed for this phase.
Run /screen-inventory <arg> if a UI surface is added in a future revision._

## Non-UI / Deferred Capabilities

_None._

| Capability | Status | Rationale | TD refs |
|-----------|--------|-----------|---------|

## Testing Requirements

### nestjs-project

| Artifact type | Required layers |
|---------------|-----------------|
| Entity (`*.entity.ts`) | Integration: constraints, defaults, `select: false` |
| Service with branching + DB | Unit: branch logic (mock repo) + Integration: DB contract |
| Service with DB only (no branching) | Integration: DB contract |
| Service with configured lib (JWT, cache) | Unit: real lib with test config |
| Service with side-effect dep (email, storage) | Integration: real capture service (Mailpit) or local adapter |
| Module with configured imports | Unit: compilation test |
| Controller | E2E only — do NOT write unit tests |
| DTO | E2E: one validation wiring test per endpoint |
| Guard (delegates to service for business logic) | E2E + Unit if complex internal logic |
| Guard (simple, delegates to Passport) | E2E only |
| Strategy (Passport) | E2E via guard |
| Pipe (custom transformation/validation) | Unit |
| Interceptor (response transform, logging) | Unit and/or E2E |
| Exception Filter | Unit + E2E |
| Middleware | E2E |

_Note: "E2E" here means HTTP-layer integration tests via supertest (routing → guards → pipes → controller → service), not browser-based testing. Queue and storage are treated as external systems — see the guide's `references/external-systems.md`._

### next-frontend

_Out of scope for this phase (backend-only) — no frontend artifacts are produced, so no layer requirements apply here. The `testing-guide-next-frontend` skill exists and applies when Fases 04–05 land the video UI._
