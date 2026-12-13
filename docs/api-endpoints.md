# API Endpoints — StreamTube

Base URL local: `http://localhost:3000`

Autenticação: endpoints marcados com **JWT** exigem o header:

```http
Authorization: Bearer <access_token>
```

O `access_token` é obtido em `POST /auth/login` (ou `POST /auth/refresh`).

Erros seguem o envelope:

```json
{
  "statusCode": 401,
  "error": "INVALID_CREDENTIALS",
  "message": "Invalid email or password"
}
```

Swagger UI (opcional): `http://localhost:3000/api/docs` — habilite com `SWAGGER_ENABLED=true` no ambiente da API.

Contrato OpenAPI versionado: `nestjs-project/openapi.json`.

Para o fluxo completo de upload (multipart + worker), veja também [`docs/phases/phase-03-videos/video-upload-runbook.md`](./phases/phase-03-videos/video-upload-runbook.md).

---

## Health / App

### `GET /`

Health check simples da API.

```bash
curl -s http://localhost:3000
```

Resposta esperada: `Hello World!` (HTTP 200).

---

## Auth

### `POST /auth/register`

Cadastra usuário e cria o canal (nickname a partir do prefixo do e-mail). Envia e-mail de confirmação.

```bash
curl -s -X POST http://localhost:3000/auth/register \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com","password":"password123"}'
```

Exemplo de resposta (201):

```json
{ "id": "uuid", "email": "user@example.com" }
```

---

### `GET /auth/confirm-email`

Confirma a conta com o token do e-mail (Mailpit em `http://localhost:8025` no ambiente local).

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  'http://localhost:3000/auth/confirm-email?token=TOKEN_DO_EMAIL'
```

Resposta esperada: HTTP 204 (sem body).

---

### `POST /auth/resend-confirmation`

Reenvia o e-mail de confirmação. Idempotente se o e-mail já estiver confirmado ou não existir.

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST http://localhost:3000/auth/resend-confirmation \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com"}'
```

Resposta esperada: HTTP 204.

---

### `POST /auth/login`

Autentica usuário confirmado e devolve o par access + refresh token.

```bash
curl -s -X POST http://localhost:3000/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com","password":"password123"}'
```

Exemplo de resposta (200):

```json
{
  "access_token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "refresh_token": "..."
}
```

---

### `POST /auth/refresh`

Rotaciona o refresh token e emite um novo par de tokens.

```bash
curl -s -X POST http://localhost:3000/auth/refresh \
  -H 'Content-Type: application/json' \
  -d '{"refresh_token":"SEU_REFRESH_TOKEN"}'
```

Exemplo de resposta (200): mesmo formato de `login`.

---

### `POST /auth/forgot-password`

Solicita e-mail de recuperação de senha. Sempre responde 204 (não revela se o e-mail existe).

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST http://localhost:3000/auth/forgot-password \
  -H 'Content-Type: application/json' \
  -d '{"email":"user@example.com"}'
```

---

### `POST /auth/reset-password`

Redefine a senha com o token do e-mail de recovery.

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST http://localhost:3000/auth/reset-password \
  -H 'Content-Type: application/json' \
  -d '{"token":"TOKEN_DO_EMAIL","new_password":"novaSenha123"}'
```

Resposta esperada: HTTP 204.

---

### `POST /auth/logout` — JWT

Revoga os refresh tokens ativos do usuário autenticado.

```bash
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST http://localhost:3000/auth/logout \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

Resposta esperada: HTTP 204.

---

### `GET /auth/me` — JWT

Retorna o payload do usuário autenticado.

```bash
curl -s http://localhost:3000/auth/me \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

Exemplo de resposta (200):

```json
{ "sub": "uuid-do-usuario", "email": "user@example.com" }
```

---

## Videos

Todos os endpoints abaixo exigem **JWT** e só operam sobre vídeos do canal do usuário autenticado.

### `POST /videos` — JWT

Pré-registra o upload: cria o vídeo em `draft` e abre multipart no object storage.

```bash
curl -s -X POST http://localhost:3000/videos \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "original_filename": "demo.mp4",
    "size_bytes": 114924,
    "mime_type": "video/mp4"
  }'
```

Exemplo de resposta (201):

```json
{
  "public_id": "N_wrLpMPMdhJ",
  "status": "draft",
  "upload_id": "...",
  "part_size": 67108864,
  "expires_at": "2026-12-14T22:46:52.415Z"
}
```

---

### `GET /videos/:publicId` — JWT

Consulta status e metadados do vídeo (útil para polling após o processamento).

```bash
curl -s "http://localhost:3000/videos/$PUBLIC_ID" \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

Exemplo de resposta (200):

```json
{
  "public_id": "N_wrLpMPMdhJ",
  "status": "ready",
  "original_filename": "demo.mp4",
  "size_bytes": 114924,
  "duration_seconds": 3,
  "width": 640,
  "height": 360,
  "video_codec": "mpeg4",
  "audio_codec": null,
  "failure_reason": null,
  "processed_at": "2026-12-13T22:47:10.000Z",
  "created_at": "2026-12-13T22:46:52.000Z",
  "updated_at": "2026-12-13T22:47:10.000Z"
}
```

Status possíveis: `draft` | `processing` | `ready` | `failed`.

---

### `GET /videos/:publicId/upload-session` — JWT

Retorna o estado da sessão de upload (para retomar envios interrompidos).

```bash
curl -s "http://localhost:3000/videos/$PUBLIC_ID/upload-session" \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

Exemplo de resposta (200):

```json
{
  "status": "uploading",
  "part_size": 67108864,
  "expires_at": "2026-12-14T22:46:52.415Z",
  "parts": [
    { "part_number": 1, "status": "uploaded", "size_bytes": 114924 }
  ]
}
```

---

### `POST /videos/:publicId/upload-parts` — JWT

Emite URLs pré-assinadas para as partes solicitadas. O cliente faz `PUT` **direto no storage** (não passa pela API).

```bash
curl -s -X POST "http://localhost:3000/videos/$PUBLIC_ID/upload-parts" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"part_numbers":[1]}'
```

Exemplo de resposta (200):

```json
{
  "parts": [
    {
      "part_number": 1,
      "url": "http://localhost:9000/streamtube-videos/...?X-Amz-Algorithm=...",
      "expires_at": "2026-12-13T23:46:53.949Z"
    }
  ]
}
```

Upload da parte no storage:

```bash
# Capture o ETag do header (sem aspas) — ele é usado em upload-complete
ETAG=$(curl -s -o /dev/null -D - -X PUT --data-binary @"/caminho/do/arquivo.mp4" "$PART_URL" \
  | tr -d '\r' | awk 'tolower($1)=="etag:"{print $2}' | tr -d '"')
echo "$ETAG"
```

---

### `POST /videos/:publicId/upload-complete` — JWT

Fecha o multipart com o ledger de partes/ETags, marca o vídeo como `processing` e enfileira o job no worker.

```bash
curl -s -X POST "http://localhost:3000/videos/$PUBLIC_ID/upload-complete" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -d "{\"parts\":[{\"part_number\":1,\"etag\":\"$ETAG\"}]}"
```

Exemplo de resposta (200):

```json
{ "public_id": "N_wrLpMPMdhJ", "status": "processing" }
```

---

### `GET /videos/:publicId/playback-url` — JWT

Emite URL pré-assinada de playback (`inline`, padrão) ou download (`attachment`). Só disponível quando o status é `ready`.

```bash
# Streaming (inline)
curl -s "http://localhost:3000/videos/$PUBLIC_ID/playback-url" \
  -H "Authorization: Bearer $ACCESS_TOKEN"

# Download
curl -s "http://localhost:3000/videos/$PUBLIC_ID/playback-url?disposition=attachment" \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

Exemplo de resposta (200):

```json
{
  "url": "http://localhost:9000/streamtube-videos/...?X-Amz-Algorithm=...",
  "expires_at": "2026-12-13T23:50:00.000Z"
}
```

---

## Índice rápido

| Método | Rota | Auth | Descrição |
|--------|------|------|-----------|
| `GET` | `/` | — | Health check |
| `POST` | `/auth/register` | — | Cadastro |
| `GET` | `/auth/confirm-email` | — | Confirma e-mail |
| `POST` | `/auth/resend-confirmation` | — | Reenvia confirmação |
| `POST` | `/auth/login` | — | Login |
| `POST` | `/auth/refresh` | — | Rotaciona tokens |
| `POST` | `/auth/forgot-password` | — | Pedido de reset |
| `POST` | `/auth/reset-password` | — | Redefine senha |
| `POST` | `/auth/logout` | JWT | Logout |
| `GET` | `/auth/me` | JWT | Usuário atual |
| `POST` | `/videos` | JWT | Pré-registro de upload |
| `GET` | `/videos/:publicId` | JWT | Status do vídeo |
| `GET` | `/videos/:publicId/upload-session` | JWT | Sessão de upload |
| `POST` | `/videos/:publicId/upload-parts` | JWT | URLs pré-assinadas |
| `POST` | `/videos/:publicId/upload-complete` | JWT | Finaliza upload |
| `GET` | `/videos/:publicId/playback-url` | JWT | URL de playback/download |
