---
title: "llama-server is the default chat engine and oMLX is opt-in"
type: decision
status: accepted
date: 2026-10-17
audience: developer
---
llama-server runs chat on every tier unless an admin chooses oMLX. oMLX was faster, but it made far more tool-name mistakes in the quality benches against Home's tool turns.

## Context
oMLX 0.7.0 (Apache-2.0, `jundot/omlx`) is an MLX engine for Apple silicon on macOS 15 or later. On the Studio with Muse Glimmer 30B it generated 32.5 tokens/s against llama-server's 26.1, read a prompt 36 to 42 percent faster and used 2 GB less memory. The owner ruled on 2026-10-17 (ENGINE-MLX-02) after the quality benches.

## Decision
- `stack.engines.chat.engine` takes `auto` (the default), `omlx`, `llama-server` or `mlx-serve`. `auto` resolves to llama-server even when oMLX and its model are installed. A named engine wins.
- oMLX runs only when it can. `resolveChatEngine` falls back to llama-server, with the reason, on a Mac that is not Apple silicon on macOS 15 or later, when the environment or the verified MLX model is missing, or when oMLX failed to start twice in a row.
- The embed role, the vision role and a judge with a model of its own stay on llama-server.
- The oMLX environment is `data/engines/omlx/0.7.0/venv`, built from one hashed requirements file. Its prompt cache is capped at 20 GB and emptied at every launch.

## Consequences
Rollback is setting `llama-server` and restarting; nothing is deleted. A failed chat engine never leaves the household without chat. No MLX chat model is pinned by default since the Muse MLX build was removed on 2026-11-17, so the disk plan has no oMLX row.

Not done: the repo's own quality benches against the engine (Home row ENGINE-MLX-02), 5 and 6 bit weights, and a Linux or Intel path.

## Alternatives we turned down
Making oMLX the default. The benches showed tool names were right in 15 of 70 cases on oMLX against 65 of 70 on llama-server before the namespace fix, and 58 of 70 after it. oMLX also made fewer tool calls on math and unit conversion, leaked raw tool markup into the visible text in 1 of 60 replies, and scored 26 of 30 on search against 28 of 30. Speed did not outweigh that.

## Where to read more
The full working notes are in the [design log](../dev.md), section "The chat engine on Apple silicon: oMLX (ENGINE-MLX-01, 2026-10-17)".
