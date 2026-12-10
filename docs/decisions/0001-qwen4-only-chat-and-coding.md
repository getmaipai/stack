---
title: "Qwen4 is the only coding model and the p128 chat model"
type: decision
status: accepted
date: 2026-12-08
audience: developer
---
On p128, Qwen4 35B-A3B Heretic v2 answers both chat and coding, and it is the only coding model. Profiles p16 to p64 still run Qwen3 8B for chat. The owner removed every older chat and coding model so the Stack carries fewer models to download, verify and keep in memory.

## Context
Before this date the Stack pinned several large chat and coding models, plus a Home coding mode that swapped between them. Each one was a separate download, a separate memory budget and a separate thing to verify. The owner decided on 2026-12-08 that one model should do both jobs.

## Decision
Qwen4 35B-A3B Heretic v2 (`qwen4-35b-a3b-heretic-v2-ud-q4-k-xl`, 4 lanes of 262,144) answers chat and coding. A lane is one slot on the chat process that serves one request at a time.

- **Removed from the catalog:** the Flash Next 177B model and its draft, the Huihui 35B and 27B chat models and their drafts, the Qwen3.6 35B and its projector, and the Qwen3.8 27B coding model and its draft. Each is listed in `retiredModels.ts`, so Tidy frees an upgraded machine's copies.
- **Kept:** Qwen4 and its draft, `qwen3-8b-instruct` (the tier fallback and Reduced chat), `qwen3-4b` (judge and Helper), `qwen3-vl-4b-instruct` (vision), and the embed, rerank, speech and picture models.
- **Coding has no model of its own.** `coding` is a role that rides the chat engine's lanes (CODER-ON-CHAT-01). No profile binds a coding model.
- **Gone:** the Home mode transaction (`homeMode.ts`, `homeModeRuntime.ts`), the `GET/POST /stack/v1/coding/mode` routes, the `stack.engines.coding.home_mode` setting, `codingModeHeavy`, the Max level of chat and coding (`heavyAt`), and the Splash coding-mode launch branch.

## Consequences
Coding never loads a second engine or model, so a coding request cannot crowd out chat. This supersedes every older design log section that names the Qwen3.8 27B coding model, Flash Next 177B, the Max chat swap, the Huihui models or the Home coding mode.

To bring a removed model back, take its repository and revision from `retiredModels.ts` and the git history of `modelCatalog.ts`.

## Where to read more
The full working notes are in the [design log](../dev.md), section "Qwen4 is the only chat and coding model (owner decision, 2026-12-08)".
