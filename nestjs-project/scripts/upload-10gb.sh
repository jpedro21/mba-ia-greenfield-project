#!/usr/bin/env bash
#
# End-to-end 10 GB upload exercise for the Phase 03 video pipeline.
#
# Runs on the HOST (macOS): it talks to the API on localhost:3000 and PUTs parts
# to the presigned URLs, which point at the public storage endpoint
# (localhost:9000) — both only resolve on the host, not inside the API container.
#
# Requires: curl, python3, stat, dd, split (all present on macOS).
#
#   FILE=/tmp/streamtube-10gb.mp4 ./nestjs-project/scripts/upload-10gb.sh
#
set -euo pipefail

API="${API:-http://localhost:3000}"
MAILPIT="${MAILPIT:-http://localhost:8025}"
FILE="${FILE:-/tmp/streamtube-10gb.mp4}"
EMAIL="${EMAIL:-uploader@example.com}"
PASSWORD="${PASSWORD:-password123}"

json_field() { python3 -c "import json,sys; d=json.load(sys.stdin); print(d$1)" 2>/dev/null || true; }

if [[ ! -f "$FILE" ]]; then
  echo "Generating a 10 GiB file at $FILE (sparse: instant, reads as zeros)…"
  mkfile -n 10g "$FILE"
fi

SIZE=$(stat -f%z "$FILE")
echo "File size: $SIZE bytes"

# ---------------------------------------------------------------- 1. an owner
echo "== registering and confirming $EMAIL"
curl -sS -X POST "$API/auth/register" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" >/dev/null || true

TOKEN=$(curl -sS "$MAILPIT/api/v1/messages" \
  | python3 -c "
import json,re,sys,urllib.request
email='$EMAIL'
data=json.load(sys.stdin)
# The list endpoint carries only a snippet — the confirmation link lives in the
# message body, so each candidate is fetched individually.
for m in data.get('messages', []):
    recipients=[r.get('Address','') for r in (m.get('To') or [])]
    if email not in recipients:
        continue
    body=json.load(urllib.request.urlopen('$MAILPIT/api/v1/message/'+m['ID']))
    blob=(body.get('Text') or '')+(body.get('HTML') or '')
    match=re.search(r'confirm-email\?token=([A-Za-z0-9._-]+)', blob)
    if match: print(match.group(1)); break
" || true)

if [[ -z "${TOKEN:-}" ]]; then
  echo "Could not read a confirmation token from Mailpit."
  echo "Open $MAILPIT, copy the confirmation token, then:"
  echo "  curl \"$API/auth/confirm-email?token=<TOKEN>\""
  exit 1
fi

curl -sS "$API/auth/confirm-email?token=$TOKEN" >/dev/null

ACCESS=$(curl -sS -X POST "$API/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}" | json_field "['access_token']")

if [[ -z "$ACCESS" ]]; then
  echo "Login failed — the account may already be confirmed; check the password."
  exit 1
fi

AUTH="Authorization: Bearer $ACCESS"

# ------------------------------------------------- 2. pre-register the draft
echo "== POST /videos (declaring $SIZE bytes)"
CREATED=$(curl -sS -X POST "$API/videos" -H "$AUTH" -H 'Content-Type: application/json' \
  -d "{\"original_filename\":\"$(basename "$FILE")\",\"size_bytes\":$SIZE,\"mime_type\":\"video/mp4\"}")

PUBLIC_ID=$(echo "$CREATED" | json_field "['public_id']")
UPLOAD_ID=$(echo "$CREATED" | json_field "['upload_id']")
PART_SIZE=$(echo "$CREATED" | json_field "['part_size']")

echo "public_id=$PUBLIC_ID part_size=$PART_SIZE expires_at=$(echo "$CREATED" | json_field "['expires_at']")"

# ------------------------------------------------------ 3. mint part URLs
PART_COUNT=$(( (SIZE + PART_SIZE - 1) / PART_SIZE ))
echo "== POST /videos/$PUBLIC_ID/upload-parts for $PART_COUNT parts"

PART_NUMBERS=$(python3 -c "import json; print(json.dumps(list(range(1,$PART_COUNT+1))))")
MINTED=$(curl -sS -X POST "$API/videos/$PUBLIC_ID/upload-parts" -H "$AUTH" \
  -H 'Content-Type: application/json' -d "{\"part_numbers\":$PART_NUMBERS}")

# ------------------------------------------------- 4. PUT each part to storage
TMPDIR_PARTS=$(mktemp -d)
LEDGER="$TMPDIR_PARTS/parts.jsonl"
: > "$LEDGER"

echo "== uploading $PART_COUNT parts of $PART_SIZE bytes straight to object storage"
echo "   (this moves the whole file over localhost — expect several minutes)"

for PART in $(seq 1 "$PART_COUNT"); do
  URL=$(echo "$MINTED" | python3 -c "
import json,sys
parts=json.load(sys.stdin)['parts']
print(next(p['url'] for p in parts if p['part_number']==$PART))")

  OFFSET=$(( (PART - 1) * PART_SIZE ))
  THIS=$PART_SIZE
  if [[ $(( OFFSET + THIS )) -gt $SIZE ]]; then
    THIS=$(( SIZE - OFFSET ))
  fi

  CHUNK="$TMPDIR_PARTS/chunk.$PART"
  dd if="$FILE" of="$CHUNK" bs=1048576 skip=$(( OFFSET / 1048576 )) count=$(( (THIS + 1048575) / 1048576 )) 2>/dev/null
  truncate -s "$THIS" "$CHUNK" 2>/dev/null || python3 -c "
import os
os.truncate('$CHUNK', $THIS)"

  ETAG=$(curl -sS -o /dev/null -D - -X PUT --data-binary "@$CHUNK" "$URL" \
    | tr -d '\r' | awk 'tolower($1)=="etag:" {print $2}')

  python3 -c "
import json
print(json.dumps({'part_number': $PART, 'etag': '$ETAG'}))" >> "$LEDGER"
  rm -f "$CHUNK"

  if (( PART % 10 == 0 )) || (( PART == PART_COUNT )); then
    echo "   uploaded part $PART/$PART_COUNT (etag ${ETAG:0:12}…)"
  fi
done

# ------------------------------------------------------------ 5. completion
LEDGER_JSON=$(python3 -c "
import json
parts=[json.loads(l) for l in open('$LEDGER')]
print(json.dumps({'parts': parts}))")

echo "== POST /videos/$PUBLIC_ID/upload-complete"
curl -sS -X POST "$API/videos/$PUBLIC_ID/upload-complete" -H "$AUTH" \
  -H 'Content-Type: application/json' -d "$LEDGER_JSON" | head -c 400
echo

# -------------------------------------------------------- 6. wait for worker
echo "== polling GET /videos/$PUBLIC_ID for the worker's outcome"
for _ in $(seq 1 60); do
  STATUS_BODY=$(curl -sS "$API/videos/$PUBLIC_ID" -H "$AUTH")
  STATUS=$(echo "$STATUS_BODY" | json_field "['status']")
  case "$STATUS" in
    ready)
      echo "$STATUS_BODY" | python3 -m json.tool
      echo
      echo "== GET /videos/$PUBLIC_ID/playback-url, then a ranged fetch"
      PLAYBACK=$(curl -sS "$API/videos/$PUBLIC_ID/playback-url" -H "$AUTH")
      URL=$(echo "$PLAYBACK" | json_field "['url']")
      curl -sS -o /dev/null -w 'range request status: %{http_code}\n' -r 0-1023 "$URL"
      break
      ;;
    failed)
      echo "processing failed (expected for a file that is not real media):"
      echo "$STATUS_BODY" | python3 -m json.tool
      break
      ;;
    *)
      sleep 2
      ;;
  esac
done

rm -rf "$TMPDIR_PARTS"
echo "done"
