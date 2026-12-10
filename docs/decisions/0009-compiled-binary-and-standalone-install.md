---
title: "The Stack ships as one compiled binary with a checksummed, rollback-safe installer"
type: decision
status: accepted
date: 2026-11-29
audience: developer
---
The Stack compiles to one binary plus real sibling folders, installed by a script that verifies a checksum and swaps a link. A bad update returns to the old build on its own.

## Context
Home's installer needs one thing to place and run. Bun's compiled binary hides ordinary files, so migrations and the speech engine needed special handling. A person may also install the Stack alone, with no Home.

## Decision
- `scripts/build-binary.sh` runs `bun build src/index.ts --compile`. The output is a folder: the binary, `migrations/` and `backend-src/` as real siblings (`release-stack.sh` also packs `admin-ui/` and `ort-wasm/`). Paths resolve from `process.execPath` when `isCompiledBinary` is set.
- The `stt` worker never runs as the compiled binary. A bun bug (`getmaipai/stack#8`) stops `sherpa-onnx-node` loading once any other `require()` is in the same build. The worker runs under a real `bun` named by `STACK_BUN_BIN`, on the dereferenced `backend-src/` copy.
- `scripts/release-stack.sh vX.Y.Z` packages `maipai-stack-<tag>-<platform>-<arch>.tar.gz` with a `SHA256SUMS` line. It makes no tag and publishes nothing.
- `scripts/install.sh` has five commands: `install`, `update`, `rollback`, `status`, `uninstall [--remove-data]`. It checks the tarball checksum before unpacking. Each build lives in `releases/<tag>/`, with `current` and `previous` links. `data/` is touched only by `uninstall --remove-data`.
- An update that does not answer `/healthz` within 30 seconds goes back to the old build.
- During an update a placeholder page holds the port, answers 503 on every path, and shows the step. If bun or the files are missing, there is no page and no failure.
- `lib/managedPython.ts` finds engine venvs whose Python link is dead, downloads pinned Python 3.12 again with the pinned uv, and raises `engines.python-missing` only if that fails.

## Consequences
The compiled `stt` path was proven live: the bundled clip returned HTTP 200 with the expected text. Home's installer must keep `backend-src/` beside the binary and set `STACK_BUN_BIN`. The same progress files live in `getmaipai/home` and must stay identical. Only the macOS arm64 speech package is bundled so far, so a Linux build is not done.

## Alternatives we turned down
For the bun bug: requiring the native `.node` file by path (too few bindings), `--external`, a true `await import()`, and hiding the require specifier. None worked.

## Where to read more
The full working notes are in the [design log](../dev.md), section "The compiled binary (HOME-STACK-01, 2026-09-21)".
