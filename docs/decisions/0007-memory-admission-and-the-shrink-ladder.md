---
title: "Memory is admitted from measured use, and a waiting job shrinks other roles to fit"
type: decision
status: accepted
date: 2026-12-05
audience: developer
---
The governor admits work on real, measured memory with no development reserve. When a generator job (video, music, picture) cannot fit, it frees memory in a fixed order: warm models, then chat and voice, then chat off.

## Context
Estimates kept being wrong. Chat admitted at 29.9 GB grew to 37.9 GB, so a queued 46 GB video waited for memory that was never free. A 24 GB development reserve sat unused while a clip waited. A 61.5 GB Max video was refused against 56.8 GB of capacity, and a Boost video waited 25 minutes behind a warm coding model.

## Decision
- **Launch flags.** The chat engine always gets `--parallel`, `--cache-ram` (default 1024 MiB) and `--ctx-checkpoints 8`. A chat model over 8 GB is admitted for the fit estimate plus the projector, the cache cap and a 2 GB output buffer.
- **One chat budget.** `splashChatMemoryPlan` is the larger of the estimate and the measured footprint, plus `stack.engines.chat.max_memory_headroom_gb`, rounded up to a whole GiB. Launch, admission and the watchdog all use it.
- **Overage.** The ledger counts each item's live bytes against its admitted peak. If chat has grown and a job waits, chat restarts between turns, never mid-request.
- **No dev reserve.** A heavy job needs real free memory less the tier's working margin (20 GB on 128 GB).
- **Job classes.** Essential, interactive or heavy, defined once in `ROLE_JOB_CLASS`.
- **Callers.** Requests carry `household`, `dev` or `test`. Household work queues first. Scripts outside a job take a lease at `POST /stack/v1/memory/admission-leases`, which expires after 15 minutes.
- **Shrink ladder** (`stack.memory.shrink_for_waiting_jobs`, default on):
  1. Unload warm idle models.
  2. Put chat and voice in Reduced, then pause judge, tts, stt and embed one at a time.
  3. Only then turn chat off.

## Consequences
The ladder takes one step per poll and only the steps the job needs. It waits for a quiet window (60 s after the last chat or voice request) and never touches a role serving a request. When the job ends, every step is undone in reverse, and a role counts as back only after its post-load check. A restore that fails 5 times raises `shrink-ladder-restore-failed.<role>`.

The default footprint estimate is 8,192 bytes per KV token (`SPLASH_KV_BYTES_PER_TOKEN`). Splash measured 33,280 bytes on the older 35B model, four times more, and admission kept the estimate.

## Alternatives we turned down
- A reserve for development work. It held 24 GB while tools used 1.3 GB.
- Letting a yielding model reload while a job waits. It won every race.

## Where to read more
The full working notes are in the [design log](../dev.md), section "Chat process memory is bounded and admitted honestly (2026-10-27)".
