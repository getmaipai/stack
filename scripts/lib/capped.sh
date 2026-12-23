#!/usr/bin/env bash
# Run a command and stop it if its process tree grows past a memory cap (2026-12-23).
# Why: a runaway `bun test` grew to 138 and 171 GB on the Studio and made macOS say "out of application memory".
# Usage: scripts/lib/capped.sh [--max-mb N] -- command args...
# Default cap: 12 percent of this computer's memory, between 2 and 16 GB, so it scales and is never wasteful.
# Override with --max-mb or MAIPAI_TEST_MAX_RSS_MB. Exit 137 means the cap stopped it.
set -u
MAX_MB="${MAIPAI_TEST_MAX_RSS_MB:-}"
if [ "${1:-}" = "--max-mb" ]; then MAX_MB="$2"; shift 2; fi
[ "${1:-}" = "--" ] && shift
if [ -z "$MAX_MB" ]; then
  total_mb=$(( $( (sysctl -n hw.memsize 2>/dev/null || awk '/MemTotal/{print $2*1024}' /proc/meminfo) ) / 1048576 ))
  MAX_MB=$(( total_mb * 12 / 100 ))
  [ "$MAX_MB" -lt 2048 ] && MAX_MB=2048
  [ "$MAX_MB" -gt 16384 ] && MAX_MB=16384
fi
set -m
"$@" &
child=$!
tree_rss_kb() {
  ps -axo pid=,ppid=,rss= | awk -v root="$child" '{p[$1]=$2; r[$1]=$3} END{
    for (i in p) { x=i; while (x!="" && x!=0 && x!=root) x=p[x]; if (x==root) s+=r[i] } print s+0 }'
}
status=0; stopped=0; tick=0
while kill -0 "$child" 2>/dev/null; do
  rss_mb=$(( $(tree_rss_kb) / 1024 ))
  if [ "$rss_mb" -gt "$MAX_MB" ]; then
    echo "capped.sh: stopped the command at ${rss_mb} MB (cap ${MAX_MB} MB). A test is using far more memory than it should: run it alone and find the leak, or raise MAIPAI_TEST_MAX_RSS_MB." >&2
    kill -TERM -- "-$child" 2>/dev/null; sleep 2; kill -KILL -- "-$child" 2>/dev/null
    stopped=1; break
  fi
  tick=$((tick+1)); if [ "$tick" -lt 8 ]; then sleep 0.25; else sleep 1; fi
done
wait "$child" 2>/dev/null; status=$?
[ "$stopped" = 1 ] && exit 137
# The command died of a signal (a crash, a kill from outside): die of the same signal, so the caller sees what it would have seen without this wrapper.
if [ "$status" -gt 128 ] && [ "$status" -lt 160 ]; then kill -s "$(kill -l $((status-128)))" $$ 2>/dev/null; fi
exit "$status"
