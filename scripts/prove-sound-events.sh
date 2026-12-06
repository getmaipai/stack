#!/usr/bin/env bash
# Measure the real sound-events route in an isolated Stack data directory.
set -euo pipefail
cd "$(dirname "$0")/.."
. "$(dirname "$0")/lib/daemon.sh"

PORT="${PORT:-8787}"
DATA="${DATA_DIR:-$PWD/data-scratch/sound-events}"
BASE="$(daemon_base "$PORT")"
CLIP="$PWD/backend/src/speech/fixtures/clover-two-seconds.wav"

daemon_port_free "$PORT" || { echo "port $PORT is in use; choose another with PORT=" >&2; exit 1; }
rm -rf "$DATA"
mkdir -p "$DATA"
daemon_start "$PORT" "$DATA" "$DATA/daemon.log"
cleanup() {
  daemon_stop
  if [ -n "${STACK_CURL_HOME:-}" ]; then rm -rf "$STACK_CURL_HOME"; fi
  if [ "${KEEP_DATA:-0}" != 1 ]; then rm -rf "$DATA"; echo "scratch data removed"; fi
}
trap cleanup EXIT

echo "== sound tagging fixture tests"
(cd backend && bun test tests/soundTagging.test.ts)

echo "== install pinned speech components in scratch data"
get_model() {
  bun -e '
    const { STACK_MODELS } = await import("./backend/src/lib/modelCatalog.ts");
    const m = STACK_MODELS.find((x) => x.id === process.argv[1]);
    if (!m?.download) throw new Error(`missing pinned model ${process.argv[1]}`);
    console.log(JSON.stringify({ id:m.id, role:m.role, ...(m.component ? {component:m.component}:{}), url:m.download.url, sha256:m.download.sha256, approx_bytes:m.download.approx_bytes, licence:m.license, revision:m.revision, ...(m.repo?{repo:m.repo}:{}), ...(m.engine?{engine:m.engine}:{}), ...(m.download.archive?{archive:true}:{}) }));
  ' "$1"
}
wait_job() {
  local id="$1" state
  while :; do
    state="$(curl -sf "$BASE/stack/v1/jobs/$id" | bun -e 'let s="";for await(const c of Bun.stdin.stream())s+=new TextDecoder().decode(c);console.log(JSON.parse(s).job.state)')"
    case "$state" in done) return;; failed|cancelled) echo "model install job $id ended $state" >&2; return 1;; esac
    sleep 1
  done
}
# The sound model goes first: the speech worker starts once the speech model lands and reads the sound model's files only at start.
for id in zipformer-small-audio-tagging-2024-04-15 silero-vad moonshine-tiny-en-int8; do
  body="$(get_model "$id")"
  job="$(curl -sf -X POST "$BASE/stack/v1/models" -H 'content-type: application/json' --data "$body" | bun -e 'let s="";for await(const c of Bun.stdin.stream())s+=new TextDecoder().decode(c);console.log(JSON.parse(s).job)')"
  echo "$id install job $job"
  wait_job "$job"
done

echo "== prove installed model and run measurements"
curl -sf "$BASE/stack/v1/models" > "$DATA/installed.json"
export BENCH_LOAD_AVERAGE="$(uptime | awk '{for(i=1;i<=NF;i++) if ($i ~ /averages:/) {gsub(/,/,"",$(i+2)); print $(i+2); exit}}')"
bun scripts/sound-events-bench.ts "$BASE" "$DATA" "$CLIP"
echo "== labeled set: precision per class and false alarms per hour"
bun scripts/sound-events-labeled-bench.ts "$BASE" "$DATA" "$CLIP" "${LABELED_OUT:-$DATA/labeled-result.md}"
