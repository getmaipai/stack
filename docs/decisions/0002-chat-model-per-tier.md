---
title: "Chat uses Qwen3 8B on p16 to p64 and Qwen4 on p128"
type: decision
status: accepted
date: 2026-11-17
audience: developer
---
Profiles p16, p32 and p64 bind Qwen3 8B as the chat model. p128 bound it too until the owner chose Qwen4 for p128 on 2026-12-06. The owner dropped the larger Muse Glimmer pins on 2026-11-17 because Qwen3 8B was the best cleared chat part left.

## Context
From 2026-10-16 (STACK-MUSE-01) the Stack pinned Muse Glimmer 30B above 24 GB. The owner removed that family on 2026-11-17, with its three chat parts, its picture projector, its MLX build and the unused Qwen3 1.7B chat parts. The Qwen3.6 35B A3B was still being vetted, so Qwen3 8B was the highest-priority chat part cleared for the Standard slot.

## Decision
- p16, p32 and p64 bind `qwen3-8b-instruct-q4-k-m` as the recommended Standard chat model. The binding sits in `PROFILE_MODEL_BINDINGS` in `profiles.ts` and in the Standard chat slot in `tiers.ts`.
- p128 starts Qwen4 for chat, as set by [0001](0001-qwen4-only-chat-and-coding.md). Qwen3 8B stays as the tier fallback.
- The judge is the small model that checks replies. On p16 it shares the chat model and process, because a separate Qwen3 4B judge would need about 3.76 GiB after chat and leave less than the 4 GiB working margin the governor's free-memory check requires.
- From p32 the judge has its own `qwen3-4b` pin and process.
- No part reads pictures through chat by default. The vision role (Qwen3-VL 4B) covers pictures.

## Consequences
An install that still has the old files boots. The parts leave the part list, the plans and the catalog, but the records stay in the store untouched, and a stored chat choice that names one still resolves to it. The Stack deletes nothing and rewrites no setting (`tests/removedChatModels.test.ts`).

The mechanism the Muse work added stays: a catalog record's `launch.chatTemplateKwargs` is passed as `--chat-template-kwargs`, and a request's own `chat_template_kwargs` win key by key.

Qwen3 8B Q4_K_M is 5,027,783,488 bytes, which is 5.03 GB or 4.68 GiB. The design log rounds to 5.0 GB, and the components page prints GiB under the label GB.

## Where to read more
The full working notes are in the [design log](../dev.md), section "The household chat pin: Qwen3 8B on every tier (2026-11-17)".
