---
title: "Coding rides the chat lanes instead of running its own model"
type: decision
status: superseded
date: 2026-12-08
audience: developer
---
Superseded design: coding first got its own on-demand model (2026-10-18), then moved onto the chat engine's lanes (2026-12). One model on one process means coding never loads a second engine.

## Context
On 2026-10-18 (CODE-STACK-01) Home's local-coding design gave the `coding` role its own model and its own llama-server process. That meant a second large model that could crowd out chat on the same machine. The design was replaced when [0001](0001-qwen4-only-chat-and-coding.md) made Qwen4 the only chat and coding model.

## Decision
The old design, now replaced:
- `coding` was an on-demand (`jit`) role with no `sharesModelWith`, `notAvailable` on p16 and p32 and `onDemand` on p64 and p128.
- Its default model was `qwen3.8-27b-ud-q4-k-m` (Unsloth `Qwen3.8-27B-UD-Q4_K_M.gguf`), with a 15-minute keep-warm default.
- Slice S2 gave it a separate launch builder (`codingServerArgs`) and its own settings under `engines.coding`.

The current design: `coding` is a role that rides the chat engine's lanes (CODER-ON-CHAT-01). A coding request is one more lane on the chat process. No profile binds a coding model.

## Consequences
Coding never starts a second engine, so a long coding job cannot push chat out of memory. The Home coding-mode routes, the `home_mode` setting and the Qwen3.8 27B pin are gone. The `stack.engines.coding.engine` setting still picks llama-server or Splash for a profile whose chat model does not serve coding.

Only p128 serves coding on the chat process: Qwen4 with 4 lanes of 262,144 tokens each. p16 and p32 have no coding role, and p64 lists coding on demand with no model bound yet.

## Where to read more
The full working notes are in the [design log](../dev.md), section "The coding role: its own model (CODE-STACK-01, slice S1, 2026-10-18)".
