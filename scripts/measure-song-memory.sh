#!/usr/bin/env bash
# R12f: measure the peak memory of a song at 30, 60, 90 and 180 s on an idle machine, and print the table for YUE2CPP_MEMORY_TABLE.
# Run only in an arm window: arm-status.json state idle or window, and the Stack status busy.running 0. Never restarts the Stack.
# Usage: bash scripts/measure-song-memory.sh   (needs the song engine built and the song model installed)
set -euo pipefail
status="${ARM_STATUS:-$HOME/Developer/github.com/getmaipai/home/data-scratch/local-model/arm-status.json}"
state="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("state"))' "$status")"
case "$state" in idle|window) ;; *) echo "arm state is $state: not an arm window, stopping."; exit 2;; esac
token="$(cat /usr/local/maipai-home/stack/data/keys/home-view-token)"
running="$(curl -fsS -H "x-maipai-home-token: $token" http://127.0.0.1:8770/stack/v1/status | python3 -c 'import json,sys;print(json.load(sys.stdin).get("busy",{}).get("running",1))')"
[ "$running" = "0" ] || { echo "the Stack is busy ($running running): stopping."; exit 2; }
for seconds in 30 60 90 180; do
  body="{\"task\":\"text2music\",\"caption\":\"folk, warm, acoustic guitar\",\"lyrics\":\"[Verse]\\nSaturday pancakes\\n[Chorus]\\nSyrup on the table\",\"duration_s\":$seconds,\"timeout_ms\":1800000,\"seed\":7}"
  curl -fsS -m 2400 -X POST -H "x-maipai-home-token: $token" -H "content-type: application/json" -d "$body" http://127.0.0.1:8770/v1/audio/music >/tmp/song-mem-$seconds.json || { echo "$seconds s: failed"; continue; }
  python3 - "$seconds" <<'PY'
import json,sys
s=sys.argv[1]; d=json.load(open(f"/tmp/song-mem-{s}.json"))
print(f"  {s}: {{ peakBytes: {int(round((d.get('mlx_peak_gb') or 0)*1e9))} }},  // duration_s {d.get('duration_s')}")
PY
done
echo "Paste the lines above into YUE2CPP_MEMORY_TABLE (packs/yue2-3b-q8-gguf/yue2cpp.ts), add a margin of 1 GB, and log it."
