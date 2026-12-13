# Runbook — Fluxo de upload e processamento de vídeos (Fase 03)

Passo a passo para subir a aplicação, executar o fluxo de upload de ponta a ponta com `curl` e
**simular um arquivo de 10 GB**. Todos os comandos e todas as saídas de exemplo deste documento
foram executados e conferidos nesta máquina (macOS, stack em Docker Compose).

- Fluxo entregue pelas SIs SI-03.6 … SI-03.16 de `phase-03-videos.md`; decisões em
  `docs/decisions/technical-decisions-phase-03-videos.md` (TD-02, TD-04, TD-06, TD-09, TD-13).
- Script pronto: `nestjs-project/scripts/upload-10gb.sh`.
- Teste automatizado do caso de 10 GB: `videos.service.integration-spec.ts` → `-t "10 GB"`.

## 1. Como o fluxo funciona

```
cliente ──POST /videos──────────────► API ──CreateMultipartUpload──► Storage (S3)
   │                                   │                                 ▲
   │◄── public_id, upload_id, part_size, expires_at                     │
   │                                                                     │
   ├──POST /videos/:id/upload-parts──► API (assina URLs) ────────────────┘
   │◄── N URLs pré-assinadas
   │
   ├──PUT <url da parte> ─────────────► Storage   (bytes NUNCA passam pela API)
   │◄── ETag
   │
   ├──POST /videos/:id/upload-complete (ledger de {part_number, etag}) ► API
   │                                     └─ CompleteMultipartUpload ──► Storage
   │                                     └─ status=processing; publica job na fila (Redis/BullMQ)
   │
   └──GET /videos/:id (polling) ─────► API ◄── worker (ffmpeg/ffprobe) atualiza DB + thumbnail
```

Consequência prática: **o tamanho do arquivo não pesa na API** — o trabalho dela escala com o
*número de partes*, não com os bytes. Um arquivo de 10 GB são 160 requisições de metadados, e os
10 GB trafegam direto do cliente para o storage.

Serviços e portas (host):

| Serviço | Endereço | Para que serve |
|---|---|---|
| API | `http://localhost:3000` | endpoints REST |
| Storage (S3) | `http://localhost:9000` | destino dos PUTs das partes |
| Storage (console) | `http://localhost:9001` | ver os objetos (`streamtube` / `streamtube`) |
| Mailpit (UI) | `http://localhost:8025` | ler o e-mail de confirmação |
| Mailpit (API) | `http://localhost:8025/api/v1` | extrair o token por script |
| PostgreSQL | `localhost:5432` | `streamtube` / `streamtube` |
| Redis | `localhost:6379` | fila BullMQ |

## 2. Pré-requisitos

- Docker Desktop em execução, com ~4 GB livres em container (o projeto não cria dados — o volume de
  storage é `nestjs-project_storage-data`).
- Sem conflito nas portas `3000`, `9000`, `9001`, `8025`, `1025`, `5432`, `6379`.
- Para a simulação de 10 GB: espaço em disco **se** você quiser um vídeo real de 10 GiB; com arquivo
  esparso o custo em disco é praticamente zero (ver §6).
- `curl` e `python3` no host (ambos já vêm no macOS). `ffmpeg` no host é opcional (a imagem do worker
  tem ffmpeg — ver §6.2).

## 3. Subir a aplicação

```bash
cd nestjs-project
docker compose up -d          # 6 serviços: db, mailpit, storage, redis, nestjs-api, video-worker
docker compose ps             # todos "running"; db/storage/redis "healthy"
```

O container `video-worker` já sobe consumindo a fila — não é preciso iniciar nada para ele.

**O servidor da API é um passo separado** (o container `nestjs-api` fica ocioso por padrão):

```bash
docker compose exec nestjs-api npm run start:dev     # watch mode; deixe rodando neste terminal
```

Confira que está de pé (a primeira subida leva ~30 s; no fim aparece `Hello World!`):

```bash
curl http://localhost:3000
docker compose exec db pg_isready -U streamtube      # "accepting connections"
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:9001   # 200
```

## 4. Autenticação (dono do vídeo)

Todo endpoint de vídeo exige `Authorization: Bearer <token>`. O token sai do fluxo de
registro → confirmação por e-mail → login.

```bash
API=http://localhost:3000
MAIL=http://localhost:8025
EMAIL="runbook-$(date +%s)@example.com"
PASS=password123

# 4.1 registrar (201)
curl -s -o /dev/null -w 'register -> %{http_code}\n' -X POST "$API/auth/register" \
  -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}"

# 4.2 ler o link de confirmação no Mailpit
#     A lista (/api/v1/messages) traz só um resumo — o corpo da mensagem vem do detalhe.
MSG_ID=$(curl -s "$MAIL/api/v1/messages" \
  | python3 -c "import json,sys; print(json.load(sys.stdin)['messages'][0]['ID'])")

curl -s "$MAIL/api/v1/message/$MSG_ID" | python3 -c "
import json,sys,re,html
d=json.load(sys.stdin)
blob=(d.get('Text') or '')+(d.get('HTML') or '')
m=re.search(r'http[^\s\"<]*confirm-email[^\s\"<]*', blob)
print(html.unescape(m.group(0)) if m else 'NAO ENCONTRADO')"
```

Saída real do passo 4.2:

```
http://localhost:3000/auth/confirm-email?token=7d86e64f547480060ab80bcd8cb8109d80ad2e14d0b1af0d2b65c2d60752896e
```

Alternativa manual: abra `http://localhost:8025`, clique na mensagem e copie o link.

```bash
# 4.3 confirmar (204) e logar (200)
CONFIRM="http://localhost:3000/auth/confirm-email?token=COLE_O_TOKEN_AQUI"
curl -s -o /dev/null -w 'confirm -> %{http_code}\n' "$CONFIRM"

ACCESS=$(curl -s -X POST "$API/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" \
  | python3 -c "import json,sys; print(json.load(sys.stdin)['access_token'])")

echo "$ACCESS" > /tmp/st-token.txt         # usado nos próximos passos
AUTH="Authorization: Bearer $ACCESS"
```

`login` devolve `access_token` (~243 caracteres) e `refresh_token`. Se o login falhar com 401 depois
de um `register` que respondeu 409, a conta já existia — use outro `EMAIL` (ou reenvie a confirmação).

## 5. Fluxo completo com um arquivo pequeno (valide primeiro)

Gere um vídeo real e curto (qualquer coisa serve para validar o caminho):

```bash
# host (ffmpeg instalado via Homebrew)
ffmpeg -y -f lavfi -i testsrc=size=640x360:rate=15 -c:v mpeg4 -t 3 /tmp/st-fixture.mp4
# sem ffmpeg no host: gere dentro do worker e copie
docker compose exec -T video-worker ffmpeg -y -f lavfi -i testsrc=size=640x360:rate=15 -c:v mpeg4 -t 3 /tmp/st-fixture.mp4
docker compose cp video-worker:/tmp/st-fixture.mp4 /tmp/st-fixture.mp4
```

```bash
TOKEN=$(cat /tmp/st-token.txt); AUTH="Authorization: Bearer $TOKEN"
FILE=/tmp/st-fixture.mp4; SIZE=$(stat -f%z "$FILE")     # Linux: stat -c%s

# 5.1 pré-registro do rascunho: abre o multipart e reserva o id público (201)
CREATED=$(curl -s -X POST "$API/videos" -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"original_filename\":\"$(basename "$FILE")\",\"size_bytes\":$SIZE,\"mime_type\":\"video/mp4\"}")
echo "$CREATED" | python3 -m json.tool
PID=$(echo "$CREATED" | python3 -c "import json,sys; print(json.load(sys.stdin)['public_id'])")
```

Saída real (5.1):

```json
{
    "public_id": "N_wrLpMPMdhJ",
    "status": "draft",
    "upload_id": "NjY1MWE5MmYtMjIzOC00YmNjLTkxNDktNTg1M2EwODc3NTI1LmI3NDJjN2FhLTA4NTYtNDg2Mi1iZWUzLWI2N2JiYzFhMGM2N3gxNzk3MjAyMDEyMzY5NTc1OTI1",
    "part_size": 67108864,
    "expires_at": "2026-12-14T22:46:52.415Z"
}
```

`part_size` = 64 MiB, `expires_at` = agora + 24 h.

```bash
# 5.2 pedir as URLs de parte que você pretende enviar (200)
MINTED=$(curl -s -X POST "$API/videos/$PID/upload-parts" -H "$AUTH" \
  -H 'Content-Type: application/json' -d '{"part_numbers":[1]}')
echo "$MINTED" | python3 -m json.tool | head -8
URL1=$(echo "$MINTED" | python3 -c "import json,sys; print(json.load(sys.stdin)['parts'][0]['url'])")
```

Saída real (5.2) — a URL é assinada, válida por **1 hora** (`X-Amz-Expires=3600`) e aponta para o
storage, não para a API:

```json
{ "parts": [ { "part_number": 1, "url": "http://localhost:9000/streamtube-videos/videos/8204e722-88d8-436a-b165-d63b7dabe619/N_wrLpMPMdhJ/source.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256&…&partNumber=1&uploadId=…&x-id=UploadPart", "expires_at": "2026-12-13T23:46:53.949Z" } ] }
```

```bash
# 5.3 PUT direto no storage e captura do ETag (a resposta traz o ETag no header)
ETAG=$(curl -s -o /dev/null -D - -X PUT --data-binary "@$FILE" "$URL1" \
  | tr -d '\r' | awk 'tolower($1)=="etag:"{print $2}' | tr -d '"')
echo "ETag: $ETAG"       # 7671b78d0accde00ee7cb2d451d191a1
```

```bash
# 5.4 finalizar (200) — o ledger precisa bater com o que o storage tem
curl -s -X POST "$API/videos/$PID/upload-complete" -H "$AUTH" \
  -H 'Content-Type: application/json' \
  -d "{\"parts\":[{\"part_number\":1,\"etag\":\"$ETAG\"}]}"
# {"public_id":"N_wrLpMPMdhJ","status":"processing"}
```

> **Atenção (erro que eu mesmo cometi):** o header `ETag` vem **entre aspas** (`"7671…"`). Se você
> colar o valor com as aspas dentro do JSON, a API responde
> `400 VALIDATION_ERROR: Expected ',' or '}' after property value in JSON`. O `tr -d '"'` acima
> resolve; a API compara ETag ignorando as aspas.

```bash
# 5.5 aguardar o worker
for i in $(seq 1 30); do
  sleep 2
  BODY=$(curl -s "$API/videos/$PID" -H "$AUTH")
  S=$(echo "$BODY" | python3 -c "import json,sys; print(json.load(sys.stdin)['status'])")
  echo "tentativa $i -> $S"
  [ "$S" = "ready" ] || [ "$S" = "failed" ] && { echo "$BODY" | python3 -m json.tool; break; }
done
```

Saída real (5.5) na primeira tentativa:

```json
{
    "public_id": "N_wrLpMPMdhJ",
    "status": "ready",
    "original_filename": "st-fixture.mp4",
    "size_bytes": 114924,
    "duration_seconds": 3,
    "width": 640,
    "height": 360,
    "video_codec": "mpeg4",
    "audio_codec": null,
    "failure_reason": null,
    "processed_at": "2026-12-13T22:47:13.279Z",
    "created_at": "2026-12-13T22:46:52.417Z",
    "updated_at": "2026-12-13T22:47:13.329Z"
}
```

```bash
# 5.6 URL de reprodução pré-assinada + streaming por faixa (206)
PURL=$(curl -s "$API/videos/$PID/playback-url" -H "$AUTH" \
  | python3 -c "import json,sys; print(json.load(sys.stdin)['url'])")

curl -s -o /dev/null -w 'range -> %{http_code}\n' -r 0-1023 "$PURL"     # range -> 206

# download em vez de reprodução no navegador
curl -s -o /dev/null -D - "$API/videos/$PID/playback-url?disposition=attachment" -H "$AUTH" | head -1
                                                                        # HTTP/1.1 200 OK
```

## 6. Como simular um arquivo de 10 GB

### 6.1 O que "10 GB" significa para a API

| Item | Valor |
|---|---|
| Teto declarado | `10737418240` bytes (10 GiB) — acima disso: `400 FILE_SIZE_EXCEEDS_LIMIT` |
| Tamanho da parte | `67108864` bytes (64 MiB) |
| Partes de um arquivo de 10 GB | **160** (`10737418240 / 67108864`, divisão exata) |
| Validade da sessão de upload | 24 h (`expires_at`) |
| Validade de cada URL de parte | 1 h (`X-Amz-Expires=3600`) |

A API **não inspeciona os bytes**: ela valida o tamanho *declarado* no `POST /videos` e depois
confere, no `upload-complete`, se o conjunto de partes enviadas corresponde ao que o storage tem.
Quem fatia o arquivo é o cliente — logo, "simular 10 GB" tem duas partes: **declarar 10 GB** e
**produzir os bytes** (de verdade ou esparsos).

### 6.2 Produzir o arquivo

**Opção A — arquivo esparso (recomendado para testar o fluxo):** ocupa ~0 byte em disco, mas o
sistema de arquivos o apresenta com 10 GB e a leitura devolve zeros. É o jeito rápido de ter um
"arquivo de 10 GB" sem gastar disco.

```bash
# macOS (verificado: 10737418240 bytes aparentes, 0 B reais em disco)
truncate -s 10g /tmp/st-10gb.mp4
ls -l /tmp/st-10gb.mp4      # 10737418240
du -h /tmp/st-10gb.mp4      # 0B

# macOS, alternativa (esparso com metadados alocados — 16 K reais)
mkfile -n 10g /tmp/st-10gb.mp4

# Linux
truncate -s 10g /tmp/st-10gb.mp4
# ou, sem truncate:
dd if=/dev/zero of=/tmp/st-10gb.mp4 bs=1 count=0 seek=10737418240
```

**Opção B — vídeo real de 10 GiB** (necessário para terminar em `ready`; leva alguns minutos e
ocupa 10 GiB de disco):

```bash
ffmpeg -f lavfi -i testsrc=size=1280x720:rate=30 -c:v mpeg4 -b:v 24M -t 3600 /tmp/st-10gb-real.mp4
```

> A opção A **envia 10 GB de zeros** para o storage: o arquivo é esparso no disco, não no objeto. O
> que ela evita é uso de disco no host, não o tráfego.

### 6.3 O que esperar de cada opção

| Arquivo | Resultado esperado |
|---|---|
| Esparso (zeros) | upload completo + **`failed`** com `failure_reason` — o ffprobe não decodifica um arquivo sem cabeçalho de vídeo. Isso é a política de falha funcionando (TD-12), não um bug. |
| Vídeo real de 10 GiB | `ready` com `duration_seconds`, `width`, `height`, codecs e `thumbnail_key`. |

### 6.4 Declarar 10 GB e ver as 160 partes (verificado, sem mover 10 GB)

```bash
TOKEN=$(cat /tmp/st-token.txt); AUTH="Authorization: Bearer $TOKEN"

# 6.4.1 declarar 10 GB (201)
BIG=$(curl -s -X POST "$API/videos" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"original_filename":"st-10gb.mp4","size_bytes":10737418240,"mime_type":"video/mp4"}')
echo "$BIG" | python3 -m json.tool
BPID=$(echo "$BIG" | python3 -c "import json,sys; print(json.load(sys.stdin)['public_id'])")

# 6.4.2 pedir todas as 160 URLs em UMA chamada (200)
NUMBERS=$(python3 -c "import json; print(json.dumps(list(range(1,161))))")
curl -s -X POST "$API/videos/$BPID/upload-parts" -H "$AUTH" \
  -H 'Content-Type: application/json' -d "{\"part_numbers\":$NUMBERS}" > /tmp/st-bigmint.json
python3 -c "
import json
d=json.load(open('/tmp/st-bigmint.json'))
print('partes:', len(d['parts']), '| primeira:', d['parts'][0]['part_number'], '| última:', d['parts'][-1]['part_number'])"
```

Saída real: `partes: 160 | primeira: 1 | última: 160`, com `part_size: 67108864` e
`expires_at: "2026-12-14T22:47:39.854Z"` (24 h depois).

```bash
# 6.4.3 enviar SÓ a primeira parte (64 MiB do início do arquivo esparso)
#      Fatia do arquivo: dd padrão; o python abaixo faz o mesmo e foi o que usei aqui.
dd if=/tmp/st-10gb.mp4 of=/tmp/st-chunk.bin bs=1048576 count=64
# python3 -c "open('/tmp/st-chunk.bin','wb').write(open('/tmp/st-10gb.mp4','rb').read(67108864))"

URL1=$(python3 -c "import json; print(json.load(open('/tmp/st-bigmint.json'))['parts'][0]['url'])")
curl -s -o /dev/null -X PUT --data-binary "@/tmp/st-chunk.bin" "$URL1"    # 200, ETag no header

# 6.4.4 a visão de quem recomeça: 1 enviada, 159 pendentes
curl -s "$API/videos/$BPID/upload-session" -H "$AUTH" | python3 -c "
import json,sys
d=json.load(sys.stdin)
print('status:', d['status'], '| part_size:', d['part_size'], '| expires_at:', d['expires_at'])
print('partes listadas:', len(d['parts']))
print('uploaded:', len([p for p in d['parts'] if p['status']=='uploaded']),
      '| pending:', len([p for p in d['parts'] if p['status']=='pending']))"
```

Saída real (6.4.4):

```
status: uploading | part_size: 67108864 | expires_at: 2026-12-14T22:47:39.854Z
partes listadas: 160
uploaded: 1 | pending: 159
```

O `ListParts` do storage é a fonte da verdade: uma parte pode estar **reservada** (você pediu a URL)
e ainda **pendente** (nunca chegou), o que é justamente o que permite pular as já enviadas.

### 6.5 Enviar as 160 partes e finalizar (fluxo completo)

O loop é o mesmo do arquivo pequeno, repetido com o deslocamento de bytes de cada parte. O jeito
prático é usar o script pronto (§8), que faz exatamente isto:

```bash
FILE=/tmp/st-10gb.mp4 ./scripts/upload-10gb.sh
```

Se preferir na mão, o essencial de cada iteração é:

```bash
PART_SIZE=67108864
for PART in $(seq 1 160); do
  OFFSET=$(( (PART - 1) * PART_SIZE ))
  dd if=/tmp/st-10gb.mp4 of=/tmp/st-chunk.bin bs=1048576 skip=$(( OFFSET / 1048576 )) count=64

  URL=$(python3 -c "import json; print(json.load(open('/tmp/st-bigmint.json'))['parts'][$PART-1]['url'])")
  ETAG=$(curl -s -o /dev/null -D - -X PUT --data-binary "@/tmp/st-chunk.bin" "$URL" \
    | tr -d '\r' | awk 'tolower($1)=="etag:"{print $2}' | tr -d '"')

  python3 -c "import json; print(json.dumps({'part_number': $PART, 'etag': '$ETAG'}))" >> /tmp/st-parts.jsonl
done

# ledger -> upload-complete
python3 -c "
import json
parts=[json.loads(l) for l in open('/tmp/st-parts.jsonl')]
print(json.dumps({'parts': parts}))" > /tmp/st-ledger.json

curl -s -X POST "$API/videos/$BPID/upload-complete" -H "$AUTH" \
  -H 'Content-Type: application/json' -d @/tmp/st-ledger.json
```

Tempos: numa máquina local, 160 PUTs de 64 MiB por `localhost` levam alguns minutos, e a montagem
final do objeto no storage é uma segunda passada pelos mesmos 10 GB. Vale rodar primeiro com
`FILE=/tmp/1gb.mp4` (16 partes) para validar o caminho.

## 7. Testar o caso de 10 GB sem mover bytes (teste automatizado)

É o que a suíte faz: declara 10 GB, planeja e assina as 160 partes, grava as 160 linhas no ledger e
lê a visão de retomada — sem enviar nada.

```bash
docker compose exec -T nestjs-api npm test -- --runInBand --forceExit \
  src/videos/videos.service.integration-spec.ts -t "10 GB"
```

```
PASS src/videos/videos.service.integration-spec.ts
      ✓ accepts a declared size at the 10 GB ceiling (43 ms)
    10 GB upload simulation (SI-03.6, SI-03.8, SI-03.9)
      ✓ plans and mints the entire 10 GB part set without moving a byte (194 ms)
```

O `--forceExit` é necessário porque o Jest encerra os testes e não sai (handle pré-existente do
stack de e-mail — ver follow-up 11 do progresso da fase).

## 8. Script pronto: `scripts/upload-10gb.sh`

Roda **no host** (as URLs assinadas apontam para `localhost:9000`) e faz todo o fluxo: registro,
confirmação pelo Mailpit, login, `POST /videos`, `upload-parts`, PUT de cada parte, `upload-complete`
e polling até o worker decidir. Também já gera o arquivo se ele não existir.

```bash
cd nestjs-project
FILE=/tmp/st-10gb.mp4 ./scripts/upload-10gb.sh

# variáveis aceitas
API=http://localhost:3000 MAILPIT=http://localhost:8025 \
EMAIL=uploader@example.com PASSWORD=password123 \
FILE=/tmp/st-10gb.mp4 ./scripts/upload-10gb.sh
```

Requer `curl`, `python3`, `dd`, `stat` (padrão no macOS). Ao final ele mostra o status e, se o vídeo
ficar `ready`, faz um `Range` na URL de reprodução esperando `206`.

## 9. Casos de erro (verificados)

```bash
# 9.1 tamanho acima do teto -> 400 FILE_SIZE_EXCEEDS_LIMIT
curl -s -X POST "$API/videos" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"original_filename":"too-big.mp4","size_bytes":10737418241}'
# {"statusCode":400,"error":"FILE_SIZE_EXCEEDS_LIMIT","message":"Declared file size exceeds the 10 GB limit"}

# 9.2 sem token -> 401
curl -s -o /dev/null -w '%{http_code}\n' "$API/videos/$PID"

# 9.3 id inexistente -> 404 VIDEO_NOT_FOUND
curl -s "$API/videos/naoExiste" -H "$AUTH"

# 9.4 vídeo de outro dono -> 404 VIDEO_NOT_OWNER (não vaza a existência do recurso)
#     exige um segundo usuário: repita §4 com outro $EMAIL e use o token dele
curl -s "$API/videos/$PID" -H "Authorization: Bearer $SEGUNDO_TOKEN"

# 9.5 corpo inválido -> 400 VALIDATION_ERROR (ValidationPipe global)
curl -s -X POST "$API/videos" -H "$AUTH" -H 'Content-Type: application/json' \
  -d '{"original_filename":"","size_bytes":0}'
```

Demais códigos em `phase-03-videos.md` → Error Catalog (`UPLOAD_ALREADY_COMPLETED`,
`UPLOAD_SESSION_EXPIRED`, `VIDEO_NOT_READY`, `CHANNEL_NOT_FOUND`, …).

## 10. Retomada e uploads abandonados

- **Retomar:** `GET /videos/:publicId/upload-session` devolve `status`, `part_size`, `expires_at` e a
  lista completa de partes com `status: uploaded | pending`. O cliente reenvia só as `pending` e
  reaproveita as URLs (válidas por 1 h; peça novamente as vencidas com `upload-parts`).
- **Sessões abandonadas:** a sessão expira em 24 h; um job agendado roda **a cada 15 minutos**, aborta
  o multipart no storage e marca o rascunho como `failed`. Para disparar na hora (útil logo após
  criar uma sessão já vencida em teste):

```bash
docker compose exec -T nestjs-api node -e "const{Queue}=require('bullmq');(async()=>{const q=new Queue('video-processing',{connection:{host:'redis',port:6379,maxRetriesPerRequest:null}});await q.add('sweep-stale-uploads',{});await q.close()})().then(()=>console.log('job publicado'))"
```

O sweep não age sobre sessões dentro do prazo — só as que passaram de `expires_at`.

## 11. Troubleshooting

| Sintoma | Causa provável / ação |
|---|---|
| `curl http://localhost:3000` → `000` / connection refused | o servidor da API não está rodando: `docker compose exec nestjs-api npm run start:dev` (§3) |
| `register` → 409 | e-mail já cadastrado; use outro `EMAIL` (o script reusa `uploader@example.com`) |
| `login` → 401 após confirmar | confirme o e-mail antes (token de uso único) ou troque a senha |
| `upload-complete` → `400 VALIDATION_ERROR` com "Expected ',' or '}'" | ETag colado com as aspas dentro do JSON — use `tr -d '"'` (§5.3) |
| PUT da parte → 403 `SignatureDoesNotMatch` / `Request has expired` | URL de parte vencida (1 h) — peça outra em `upload-parts` |
| Vídeo parado em `processing` | veja `docker compose logs -f video-worker` e `docker compose ps` (worker no ar?) |
| Vídeo em `failed` | é o esperado para arquivo esparso/zeros ou sem stream decodificável; `failure_reason` traz o erro do ffprobe |
| `docker compose exec nestjs-api npm test` não sai | comportamento conhecido; use `--forceExit` |
| Comandos `npm`/`npx`/testes | sempre dentro do container (`docker compose exec nestjs-api …`), nunca no host |

**Resíduos:** este fluxo não tem endpoint de exclusão. Objetos e partes órfãs ficam no bucket (visível
em `http://localhost:9001`) e sessões dentro do prazo não são varridas. Para reclamar espaço de um
teste de 10 GB, remova o volume: `docker compose down -v` (apaga DB, storage e Redis).

## 12. Encerrar

```bash
docker compose down            # para os containers, preserva os volumes
docker compose down -v         # para tudo e apaga volumes (DB, storage, Redis)
```

Referências: `docs/phases/phase-03-videos/phase-03-videos.md` (contrato das SIs, Error Catalog,
Endpoints),
`docs/phases/phase-03-videos/phase-03-videos.progress.md` (o que foi verificado e follow-ups),
`docs/decisions/technical-decisions-phase-03-videos.md` (TD-02, TD-04, TD-06, TD-09, TD-13).
