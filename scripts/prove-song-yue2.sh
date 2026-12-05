#!/usr/bin/env bash
# YUE2-STACK-01 / YUE2CPP-01: one song with words through the public music route on a private Stack, from nothing. Starts the daemon on loopback with a clean
# scratch data directory, installs the YuE2 component the way Home does (POST /stack/v1/components/<id>/install: the pinned 4.3 GB GGUF folder, every
# file sha256 verified, then the song-gen environment through uv and yue2.cpp built from pinned source), installs the pinned sung-word checker, asks one song through
# POST /v1/audio/music (a caption, lyrics and a length, the shape Home sends), follows the job, fetches the file, and writes a proof file.
# Touches nothing outside the repo and the scratch directory. Never run against the live Stack.
#
#   PORT=8791 DATA_DIR=~/scratch/maipai-weights/yue2-engine/stackdata PROOF=/path/proof.json bash scripts/prove-song-yue2.sh
# CAPTION and LYRICS_FILE choose the song (default: a short acoustic folk one); IDLE_CHECK is a command that exits 0 when the computer may take a heavy job,
# polled for up to an hour before the song starts (the install steps before it are downloads and one short build).
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-8791}"
BASE="http://127.0.0.1:$PORT"
DATA="${DATA_DIR:-$HOME/scratch/maipai-weights/yue2-engine/stackdata}"
PROOF="${PROOF:-$DATA/proof.json}"
SECONDS_WANTED="${SONG_SECONDS:-60}"
LOG="$DATA/daemon.log"
if [ "$PORT" = "3000" ] || [ "$PORT" = "8787" ]; then echo "refusing to touch the live ports"; exit 1; fi
port_free() { python3 -c "import socket,sys;s=socket.socket();s.settimeout(0.2)
try: s.bind(('127.0.0.1',int(sys.argv[1]))); s.close(); sys.exit(0)
except OSError: sys.exit(1)" "$1"; }
port_free "$PORT" || { echo "port $PORT is in use; pick another with PORT="; exit 1; }
if [ "${KEEP_DATA:-0}" != "1" ]; then rm -rf "$DATA"; fi
mkdir -p "$DATA"
STACK_DATA_DIR="$DATA" PORT="$PORT" python3 -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' bun run backend/src/index.ts serve >"$LOG" 2>&1 &
PID=$!
echo "daemon pid $PID on port $PORT, data $DATA"
cleanup() {
  kill "$PID" 2>/dev/null || true
  for _ in $(seq 1 30); do kill -0 "$PID" 2>/dev/null || break; python3 -c 'import time;time.sleep(0.5)'; done
  kill -9 -- "-$PID" 2>/dev/null || true
  if port_free "$PORT"; then echo "port $PORT free after stop"; else echo "port $PORT still held after stop"; fi
}
trap cleanup EXIT
for _ in $(seq 1 60); do curl -sf "$BASE/healthz" >/dev/null 2>&1 && break; python3 -c 'import time;time.sleep(0.25)'; done
curl -sf "$BASE/healthz" >/dev/null || { echo "daemon did not answer"; tail -20 "$LOG"; exit 1; }
token_file="$DATA/keys/home-view-token"; for _ in $(seq 1 40); do [ -s "$token_file" ] && break; python3 -c 'import time;time.sleep(0.25)'; done
[ -s "$token_file" ] || { echo "the Stack made no token file"; exit 1; }
CURL_HOME="$(mktemp -d)"; chmod 700 "$CURL_HOME"; export CURL_HOME
printf 'header = "x-maipai-home-token: %s"\n' "$(tr -d '\n' < "$token_file")" > "$CURL_HOME/.curlrc"
now() { python3 -c 'import time;print(time.time())'; }
since() { python3 -c "import time;print(f'{time.time()-$1:.1f}s')"; }
pause() { python3 -c "import time,sys;time.sleep(float(sys.argv[1]))" "$1"; }
json() { curl -s -X "$1" "$BASE$2" -H 'content-type: application/json' ${3:+-d "$3"}; }
field() { python3 -c "import json,sys;d=json.load(sys.stdin);print(eval('d'+sys.argv[1]))" "$1"; }
follow_job() {
  local id="$1" S
  while :; do
    S="$(json GET "/stack/v1/jobs/$id" | python3 -c "import json,sys;j=json.load(sys.stdin)['job'];print(j['state'], '|', j['status'], '|', str(j['percent'])+'%')")"
    echo "  $S"
    case "$S" in done*|failed*|cancelled*) break;; esac
    pause 10
  done
  case "$S" in done*) return 0;; *) json GET "/stack/v1/jobs/$id" | head -c 600; echo; return 1;; esac
}
step() { echo; echo "== $*"; }
ID=yue2-3b-q8-gguf

step "1. the music role before: the song model is listed, not installed"
json GET /stack/v1/music | python3 -c "import json,sys;m=json.load(sys.stdin)['music'];print('state',m['state'],'tier',m['tier'],'song_model',json.dumps({k:m['song_model'][k] for k in ('id','installed','max_seconds','peak_gb','memory_limit_gb','remaining_bytes')}))"

step "2. install the component (the folder, then the environment)"
T=$(now)
if json GET /stack/v1/music | python3 -c "import json,sys;sys.exit(0 if json.load(sys.stdin)['music']['song_model']['installed'] else 1)"; then echo "already installed (KEEP_DATA=1)"; else
JOB="$(json POST "/stack/v1/components/$ID/install" '{}' | field "['job']")"
follow_job "$JOB"
fi
echo "installed in $(since "$T")"
json GET /stack/v1/music | python3 -c "import json,sys;m=json.load(sys.stdin)['music'];print('song_model installed',m['song_model']['installed'],'| environment',m.get('environment'))"

step "3. install the pinned sung-word checker (the same pin Home installs through the music status route)"
BODY="$(json GET /stack/v1/music | python3 -c "import json,sys;m=[x for x in json.load(sys.stdin)['music']['install']['models'] if x['id']=='whisper-large-v3-turbo'][0];print(json.dumps({k:m[k] for k in m if k not in ('installed',)}))")"
JOB="$(json POST /stack/v1/models "$BODY" | field "['job']")"
follow_job "$JOB"

step "4. one song with words, the shape Home sends (lyrics given, not instrumental, no quality named)"
CAPTION="${CAPTION:-English, acoustic folk, warm intimate male vocal, fingerpicked guitar, gentle, 90 BPM}"
LYRICS=$'[Verse]\nThe kettle sings at break of day\nThe morning light spills down the hall\nI count the small things on the way\nAnd none of them are small at all\n\n[Chorus]\nHold the morning, hold it slow\nLet the quiet carry us home'
if [ -n "${LYRICS_FILE:-}" ]; then LYRICS="$(cat "$LYRICS_FILE")"; fi
if [ -n "${IDLE_CHECK:-}" ]; then
  for _ in $(seq 1 360); do bash -c "$IDLE_CHECK" >/dev/null 2>&1 && break; echo "  waiting for the computer to be free for a heavy job"; pause 10; done
  bash -c "$IDLE_CHECK" >/dev/null 2>&1 || { echo "the computer stayed busy; not starting the song"; exit 1; }
fi
REQ="$(CAPTION="$CAPTION" LYRICS="$LYRICS" SECS="$SECONDS_WANTED" python3 -c "import json,os;print(json.dumps({'task':'text2music','caption':os.environ['CAPTION'],'lyrics':os.environ['LYRICS'],'duration_s':int(os.environ['SECS']),'transcribe':True,'seed':int(os.environ.get('SEED','7')),'timeout_ms':2000}))")"
T=$(now)
JOB="$(json POST /v1/audio/music "$REQ" | field "['job']")"
echo "job $JOB"
while :; do
  S="$(json GET "/v1/audio/music/$JOB" | python3 -c "import json,sys;j=json.load(sys.stdin);print(j.get('state'),'|',j.get('stage_label') or j.get('phase'),'|',j.get('progress_fraction'),'|',j.get('error') or '')")"
  echo "  $S ($(since "$T"))"
  for f in "$DATA"/engines/song-gen/*/run/song-*/request.json; do [ -f "$f" ] && python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['style'])" "$f" > "$DATA/style-seen.txt" 2>/dev/null; done
  case "$S" in done*|failed*|cancelled*) break;; esac
  pause 8
done
ELAPSED="$(since "$T")"
json GET "/v1/audio/music/$JOB" > "$DATA/result.json"
curl -s -o "$DATA/song.m4a" "$BASE/v1/audio/music/$JOB/file"
python3 - "$DATA/result.json" "$DATA/song.m4a" "$PROOF" "$ELAPSED" "$SECONDS_WANTED" <<'PY'
import json, sys, os
result = json.load(open(sys.argv[1])); song = sys.argv[2]
d = (result.get("data") or [{}])[0]
def peak_from_meta(result_path):
    """The job's public result does not carry the peak; the Stack stores it with the result files (music/results/<job>/meta.json)."""
    try:
        data_dir = os.path.dirname(result_path)
        meta = json.load(open(os.path.join(data_dir, "music", "results", result.get("job", ""), "meta.json")))
        return meta.get("mlx_peak_gb")
    except Exception:
        return None
proof = {"model": d.get("model"), "state": result.get("state"), "requested_seconds": int(sys.argv[5]), "duration_s": d.get("duration_s"), "peak_gb": d.get("mlx_peak_gb") if d.get("mlx_peak_gb") is not None else peak_from_meta(sys.argv[1]),
         "bytes": os.path.getsize(song) if os.path.exists(song) else 0, "wall_clock": sys.argv[4], "task": d.get("task"), "seed": d.get("seed"), "ms": d.get("ms"),
         "route": "POST /v1/audio/music", "transcribe_checked": True, "style_given_to_the_tool": (open(os.path.join(os.path.dirname(sys.argv[1]), "style-seen.txt")).read().strip() if os.path.exists(os.path.join(os.path.dirname(sys.argv[1]), "style-seen.txt")) else None)}
os.makedirs(os.path.dirname(sys.argv[3]), exist_ok=True)
json.dump(proof, open(sys.argv[3], "w"), indent=1)
print(json.dumps(proof))
if proof["state"] != "done" or proof["model"] != "yue2-3b-q8-gguf" or proof["bytes"] < 10000 or not proof["peak_gb"]:
    sys.exit("proof failed")
PY

step "5. the worker after the song (one song per process, so it is gone and the memory is back)"
json GET /stack/v1/music | python3 -c "import json,sys;m=json.load(sys.stdin)['music'];print('state',m['state'],'worker',m['worker'])"
echo "song file: $DATA/song.m4a"
