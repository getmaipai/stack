#!/usr/bin/env bash
# The coding component (PREP-37): the Codex and Claude Code adapters with the codex program they bring, the sandbox tool they run inside,
# and the secret scanner. The caller (Home's installer) says where it goes and which Bun to use; every version, checksum and download
# address is here. The programs start with `node`, which a hub does not have, so <dest>/bin/node is that Bun. Nobody's sign-in is
# installed: each person signs in from Home, into their own folder.
#
# Usage: install.sh <dest> <bun> [--dry-run]. Exit 1 when it could not install; the caller decides whether that stops anything.
set -euo pipefail

DEST="${1:-}"
BUN="${2:-}"
[ -n "$DEST" ] && [ -n "$BUN" ] || { echo "Usage: install.sh <dest> <bun> [--dry-run]" >&2; exit 64; }
PINS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GITLEAKS_VERSION="8.30.1"
FAILED="Could not install the coding component (a download, a checksum or the unpacking failed), so Codex and Claude Code stay off. Check the internet connection, then run the installer again."

gitleaks_target() {
  case "$(uname -s)/$(uname -m)" in
    Darwin/arm64) echo "darwin_arm64 b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5" ;;
    Darwin/x86_64) echo "darwin_x64 dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709" ;;
    Linux/aarch64 | Linux/arm64) echo "linux_arm64 e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080" ;;
    Linux/x86_64) echo "linux_x64 551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb" ;;
    *) return 1 ;;
  esac
}

sha256_of() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1"; else sha256sum "$1"; fi | awk '{print $1}'; }

pair=$(gitleaks_target) || { echo "There is no coding component for this computer ($(uname -s) $(uname -m)), so Codex and Claude Code stay off."; exit 1; }
target="${pair%% *}"
want_sha="${pair##* }"
if [ "${3:-}" = "--dry-run" ]; then
  echo "[dry-run] would install the coding component (the versions in bun.lock and gitleaks ${GITLEAKS_VERSION}) into ${DEST}"
  exit 0
fi
want="${GITLEAKS_VERSION}-$(sha256_of "${PINS}/bun.lock")"
if [ "$(cat "${DEST}/.installed" 2>/dev/null || true)" = "$want" ]; then exit 0; fi

echo "Installing the coding component (Codex and Claude Code) into ${DEST}..."
tmp=$(mktemp -d) || { echo "$FAILED"; exit 1; }
new="${DEST}.new"
trap 'rm -rf "$tmp" "$new"' EXIT
if rm -rf "$new" && mkdir -p "$new/bin" \
  && cp "${PINS}/package.json" "${PINS}/bun.lock" "$new/" \
  && (cd "$new" && BUN_INSTALL_CACHE_DIR="${tmp}/bun-cache" "$BUN" install --frozen-lockfile --production >/dev/null) \
  && curl -fsSL "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_${target}.tar.gz" -o "${tmp}/gitleaks.tar.gz" \
  && [ "$(sha256_of "${tmp}/gitleaks.tar.gz")" = "$want_sha" ] \
  && tar -xzf "${tmp}/gitleaks.tar.gz" -C "$new/bin" gitleaks \
  && chmod 755 "$new/bin/gitleaks" \
  && ln -s "$BUN" "$new/bin/node" \
  && chmod -R a+rX "$new" \
  && printf '%s\n' "$want" >"$new/.installed" \
  && rm -rf "$DEST" && mv "$new" "$DEST"; then
  exit 0
fi
echo "$FAILED"
exit 1
