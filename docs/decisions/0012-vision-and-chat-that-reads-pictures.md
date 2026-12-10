---
title: "One resident chat process that reads pictures replaces a second vision model"
type: decision
status: accepted
date: 2026-10-06
audience: developer
---
The Stack ships a picture-reading chat model so one process can answer text and pictures. A separate `vision` role stays as an on-demand fallback, because it did not fit beside chat on the 24 GB machine.

## Context
The `vision` role first got its own model and process, Qwen3-VL-4B-Instruct (Q4_K_M 2,497,281,664 bytes plus a Q8_0 projector of 453,974,304 bytes), because chat's text-only process cannot read a picture. A projector is the file that turns image data into tokens the language model understands.

## Decision
- **Vision role.** Launched on llama-server b10797 with `--mmproj`, one slot and an 8,192-token context. A 16 by 16 red PNG check proves the projector reads a picture. The governor admits it as `jit`, loaded on demand and unloaded when idle. It never evicts a resident role.
- **Chat that reads pictures.** Jesse chose one resident process over a second vision model. The Stack ships Qwen3-VL-8B-Instruct as a selectable chat model (Q4_K_M 5,027,784,800 bytes, Q8_0 projector 752,289,728 bytes, Apache-2.0).
- **Picture cost.** `--image-max-tokens 2560` caps one picture at 2,560 tokens of the window.
- **Rollback.** Qwen3-8B stays pinned and installed on every tier for one release. p16's binding moves only on Jesse's go.

The current vision pin per profile is listed in `docs/components.md`.

## Consequences
A chat process with a projector keeps its declared slots. Chunk reuse is off, since llama-server disables it for multimodal. Measured 2026-10-06 on the 24 GB laptop, the VL-8B used 8.43 GB after load and 9.73 GB after one picture. Admission for the 4B vision role needed about 8.5 GB available, so p16 keeps `vision` in `notAvailable`.
Not decided yet: the fit plan picked a 108,544-token context for the VL-8B, which needs about 20 GB free. The record sets no ceiling today. The owner has to choose between a 40,960 ceiling for the chat record and a plan that never picks a context admission cannot admit.

## Alternatives we turned down
- **A second vision process beside chat.** It did not fit on 24 GB under the governor's rules.
- **A smaller chat context.** It is not a lever for this problem.

## Where to read more
The full working notes are in the [design log](../dev.md), sections "The vision role (VISION-01b, 2026-10-06)" and "The chat model reads pictures (VISION-02b, 2026-10-06)".
