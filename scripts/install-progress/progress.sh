# Install progress helper, sourced by an installer. See server.ts for what the placeholder serves. Everything here is best effort:
# a missing bun, a busy port or an unwritable folder never fails an install; the person just sees no progress page.
#
#   . progress.sh
#   progress_init <dir> "<product title>" "stop:Stopping" "build:Building" ...   # dir is created; steps are id:label
#   progress_hold <port> <host>        # start a placeholder on a port whose service is down (waits for the port to free up)
#   progress_step <id> <percent> <next-percent> <expected-seconds> "<plain message>"
#   progress_release [port]            # stop the placeholder on one port (or all) right before the real service starts
#   progress_done | progress_fail "<what to do next>"
# The same file lives in getmaipai/stack and getmaipai/home (scripts/lib/install-progress/); keep them identical.

PROGRESS_DIR=""; PROGRESS_TITLE=""; PROGRESS_STEPS=""; PROGRESS_T0=""; PROGRESS_LAST=""
PROGRESS_SERVER="${MAIPAI_PROGRESS_SERVER:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/server.ts}"

progress__esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' | tr -d '\n\r\t'; }

progress__write() { # state step percent next seconds message hint
  [ -n "$PROGRESS_DIR" ] || return 0
  local steps="" s id label
  for s in $PROGRESS_STEPS; do id="${s%%:*}"; label="${s#*:}"; label="${label//_/ }"
    steps="${steps:+$steps,}{\"id\":\"$(progress__esc "$id")\",\"label\":\"$(progress__esc "$label")\"}"
  done
  printf '{"state":"%s","title":"%s","step":"%s","percent":%s,"nextPercent":%s,"stepSeconds":%s,"message":"%s","hint":"%s","startedAt":%s000,"steps":[%s]}\n' \
    "$1" "$(progress__esc "$PROGRESS_TITLE")" "$(progress__esc "$2")" "${3:-0}" "${4:-0}" "${5:-90}" "$(progress__esc "$6")" "$(progress__esc "${7:-}")" "$PROGRESS_T0" "$steps" \
    > "$PROGRESS_DIR/status.json.tmp.$$" 2>/dev/null && mv -f "$PROGRESS_DIR/status.json.tmp.$$" "$PROGRESS_DIR/status.json" 2>/dev/null || rm -f "$PROGRESS_DIR/status.json.tmp.$$" 2>/dev/null
  return 0
}

progress_init() {
  PROGRESS_DIR="$1"; PROGRESS_TITLE="$2"; shift 2; PROGRESS_STEPS="$*"; PROGRESS_T0="$(date +%s)"
  mkdir -p "$PROGRESS_DIR" 2>/dev/null || { PROGRESS_DIR=""; return 0; }
  chmod 755 "$PROGRESS_DIR" 2>/dev/null || true
  progress_release   # a placeholder left by an earlier run that failed
  rm -f "$PROGRESS_DIR"/*.pid 2>/dev/null || true
  progress__write running "" 2 6 30 "Getting ready."
  return 0
}

progress_step() { PROGRESS_LAST="$*"; progress__write running "$1" "$2" "$3" "$4" "$5"; return 0; }

progress_hold() {
  local port="$1" host="${2:-127.0.0.1}" bun_bin="${PROGRESS_BUN:-}"
  [ -n "$PROGRESS_DIR" ] && [ -f "$PROGRESS_SERVER" ] || return 0
  [ -n "$bun_bin" ] || bun_bin="$(command -v bun 2>/dev/null || true)"
  [ -n "$bun_bin" ] && [ -x "$bun_bin" ] || return 0
  case "$port" in ''|*[!0-9]*) return 0 ;; esac
  [ ! -f "$PROGRESS_DIR/$port.pid" ] || return 0
  nohup "$bun_bin" "$PROGRESS_SERVER" --port "$port" --host "$host" --dir "$PROGRESS_DIR" --title "$PROGRESS_TITLE" --max-seconds "${PROGRESS_MAX_SECONDS:-3600}" >/dev/null 2>&1 &
  echo "$!" > "$PROGRESS_DIR/$port.pid"
  disown 2>/dev/null || true
  return 0
}

progress_release() {
  [ -n "$PROGRESS_DIR" ] || return 0
  local f pid
  for f in "$PROGRESS_DIR"/${1:-*}.pid; do
    [ -f "$f" ] || continue
    pid="$(cat "$f" 2>/dev/null)"; [ -z "$pid" ] || kill "$pid" 2>/dev/null || true
    rm -f "$f"
  done
  return 0
}

# Keeps the last "done" visible only to pages already open: the placeholders go, the real service answers, pages reload.
progress_done() { progress__write done "" 100 100 1 "Ready."; progress_release; return 0; }
progress_fail() { progress__write failed "${PROGRESS_LAST%% *}" 0 0 1 "The update stopped before it finished." "$1"; return 0; }
