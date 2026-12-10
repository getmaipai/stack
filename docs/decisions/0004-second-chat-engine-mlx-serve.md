---
title: "mlx-serve is the second chat engine"
type: decision
status: accepted
date: 2026-09-20
audience: developer
---
The Stack added mlx-serve as a second chat engine beside llama-server. It ships as a prebuilt archive with the same shape as llama-server's, so it installs and rolls back with no new machinery.

## Context
The Stack needed an MLX engine for Apple silicon (STACK-93). The prebuilt rule says to prefer a released build over one we assemble. `ddalcu/mlx-serve` (MIT, native Zig, no Python) publishes `mlx-serve-bin-macos-arm64.tar.gz` (v26.9.4, 2026-09-17, 72.1 MB, sha256 `5a8b1631…`).

## Decision
- The archive holds one binary and its libraries. It installs, swaps and rolls back through the engine store and the Catalog engine index.
- It answers `GET /health` and a `GET /props` in llama-server's shape, so the supervisor's one identity reader and post-load check serve both engines.
- `stack.engines.chat.engine` (a `needs_restart` setting) names the chat engine. It took `llama-server` or `mlx-serve` when this landed and now also takes `auto` and `omlx`. A model record names the engine it is for, so switching is the setting plus a restart.
- The setting refuses an engine with no pinned build for the machine.
- An MLX model is a directory of files, so the store gained multi-file pins (`download.files`, each with path, size and sha256).

## Consequences
Proven live on a 24 GB Apple M4 Pro laptop: the archive installed in 2.2 s, nine model files (984 MB) downloaded and verified in 50.6 s, and the first completion answered in 1.88 s including spawn and load. The process measured 1,244,874,360 bytes, inside the governor's estimate of 984 MB times 1.4.

The Studio bench (STACK-14) is still to put the two engines side by side on one model. The MLX weights pin used here (`mlx-community/Qwen3-1.7B-4bit`) was removed on 2026-11-17, and no MLX chat model is pinned now. Later, [0003](0003-llama-server-default-omlx-opt-in.md) kept llama-server as the default.

## Alternatives we turned down
oMLX (`jundot/omlx`, Apache-2.0, Python) was rejected for now. Its releases ship wheels for macOS 15 and later only, on GitHub rather than PyPI. It would need a uv environment and a raised macOS floor for the chat role. It stayed the named alternative for the Studio bench, and was adopted as an opt-in engine on 2026-10-17.

## Where to read more
The full working notes are in the [design log](../dev.md), section "The second chat engine: mlx-serve (STACK-93, 2026-09-20)".
