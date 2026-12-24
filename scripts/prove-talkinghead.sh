#!/usr/bin/env bash
# TALKINGHEAD-01: the talking-head role through the public route, for real, on a PRIVATE Stack (never the live one). Starts the daemon on loopback
# with a clean scratch data directory and its own port (default 8773), asks for a clip through POST /v1/videos/talking-head (the first request
# downloads the pinned weights and the pinned source, checks both by sha256, builds the program with CMake and Apple's command line tools: minutes,
# first time only), then asks again warm. Prints the wall seconds, the engine's own peak memory footprint (from the job result) and where the clip
# and three frames were saved. Also shows the gate refusals. Touches nothing outside the repo, the scratch directory and OUT.
#
#   PICTURE=/path/to/portrait.jpg AUDIO=/path/to/line-16k-mono.wav bash scripts/prove-talkinghead.sh
#   PORT=8773 DATA_DIR=/tmp/th-data OUT=/tmp/th-out KEEP_DATA=1 STACK_MEDIA_FFMPEG=/path/to/ffmpeg bash scripts/prove-talkinghead.sh
# Needs: CMake on the PATH (or the song engine installed), the Xcode command line tools, ffmpeg (the Stack fetches its own unless STACK_MEDIA_FFMPEG names one).
set -euo pipefail
cd "$(dirname "$0")/.."

PICTURE="${PICTURE:-${1:-}}"; AUDIO="${AUDIO:-${2:-}}"
[ -n "$PICTURE" ] && [ -f "$PICTURE" ] && [ -n "$AUDIO" ] && [ -f "$AUDIO" ] || { echo "usage: PICTURE=/path/portrait.jpg AUDIO=/path/line.wav bash scripts/prove-talkinghead.sh"; exit 1; }
PORT="${PORT:-8773}"
[ "$PORT" != "8770" ] || { echo "port 8770 is the live Stack; pick another with PORT="; exit 1; }
BASE="http://127.0.0.1:$PORT"
DATA="${DATA_DIR:-$PWD/data-scratch/talkinghead}"
OUT="${OUT:-/tmp/maipai-talking-head}"
LOG="$DATA/daemon.log"
mkdir -p "$OUT"

port_free() { python3 -c "import socket,sys;s=socket.socket();s.settimeout(0.2)
try: s.bind(('127.0.0.1',int(sys.argv[1]))); s.close(); sys.exit(0)
except OSError: sys.exit(1)" "$1"; }
port_free "$PORT" || { echo "port $PORT is in use; pick another with PORT="; exit 1; }
rm -rf "$DATA"; mkdir -p "$DATA"

STACK_DATA_DIR="$DATA" PORT="$PORT" python3 -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' bun run backend/src/index.ts serve >"$LOG" 2>&1 &
PID=$!
echo "private Stack pid $PID on port $PORT, data $DATA"
cleanup() {
  kill "$PID" 2>/dev/null || true
  for _ in $(seq 1 30); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
  kill -9 -- "-$PID" 2>/dev/null || true
  if port_free "$PORT"; then echo "port $PORT free after stop"; else echo "port $PORT still held after stop"; fi
  [ -n "${CURL_HOME:-}" ] && rm -rf "$CURL_HOME"
  if [ "${KEEP_DATA:-0}" != "1" ]; then rm -rf "$DATA"; echo "scratch data removed"; fi
}
trap cleanup EXIT
for _ in $(seq 1 60); do curl -sf "$BASE/healthz" >/dev/null 2>&1 && break; sleep 0.25; done
curl -sf "$BASE/healthz" >/dev/null || { echo "daemon did not answer"; tail -20 "$LOG"; exit 1; }

token_file="$DATA/keys/home-view-token"; for _ in $(seq 1 40); do [ -s "$token_file" ] && break; sleep 0.25; done
[ -s "$token_file" ] || { echo "the Stack made no token file at $token_file"; exit 1; }
CURL_HOME="$(mktemp -d)"; chmod 700 "$CURL_HOME"; export CURL_HOME
printf 'header = "x-maipai-home-token: %s"\n' "$(tr -d '\n' < "$token_file")" > "$CURL_HOME/.curlrc"

now() { python3 -c 'import time;print(time.time())'; }
since() { python3 -c "import time;print(f'{time.time()-$1:.1f}s')"; }
step() { echo; echo "== $*"; }
post() { # post <label> <extra curl args...>: POST the form, print status, body into $DATA/<label>.json
  local label="$1"; shift
  curl -s -o "$DATA/$label.json" -w "HTTP %{http_code} in %{time_total}s\n" -X POST "$BASE/v1/videos/talking-head" "$@"
}

step "1. gates: no audience, then no consent (never reaches the model)"
post gate1 -F "image=@$PICTURE" -F "audio=@$AUDIO" -F photo_consent=true; cat "$DATA/gate1.json"; echo
post gate2 -F "image=@$PICTURE" -F "audio=@$AUDIO" -F audience=adult; cat "$DATA/gate2.json"; echo

step "2. a picture with no face (this request also does the one-time install)"
python3 - "$DATA/blank.png" <<'PY'
import struct, sys, zlib
w = h = 512
raw = b"".join(b"\x00" + bytes([128, 128, 128]) * w for _ in range(h))
def chunk(kind, data): return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
open(sys.argv[1], "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
PY
T=$(now); post noface -F "image=@$DATA/blank.png" -F "audio=@$AUDIO" -F audience=adult -F photo_consent=true -F timeout_ms=600000 || true
cat "$DATA/noface.json"; echo; echo "wall $(since $T)"

step "3. a real clip, cold (the model loads from disk)"
T=$(now); post cold -F "image=@$PICTURE" -F "audio=@$AUDIO" -F audience=adult -F photo_consent=true -F timeout_ms=600000; echo "wall $(since $T)"
step "4. the same again, warm"
T=$(now); post warm -F "image=@$PICTURE" -F "audio=@$AUDIO" -F audience=adult -F photo_consent=true -F timeout_ms=600000; echo "wall $(since $T)"

python3 - "$DATA/warm.json" "$OUT" "$BASE" <<'PY'
import json, subprocess, sys
body = json.load(open(sys.argv[1])); out = sys.argv[2]; base = sys.argv[3]
if not body.get("data"): print("no clip:", json.dumps(body)[:300]); sys.exit(1)
clip = body["data"][0]
print(json.dumps({k: clip[k] for k in ("width", "height", "fps", "frames", "seconds", "bytes", "has_audio", "face_box", "ms", "peak_bytes")}))
subprocess.run(["curl", "-s", "-o", f"{out}/clip.mp4", base + clip["url"]], check=True)
PY
FF="${STACK_MEDIA_FFMPEG:-$(command -v ffmpeg)}"
for T in 0.2 2 3.6; do "$FF" -v error -y -ss "$T" -i "$OUT/clip.mp4" -frames:v 1 "$OUT/frame-$T.png"; done
ls -l "$OUT"
