---
title: "Pictures run on a managed ComfyUI engine with one pinned Stable Diffusion checkpoint"
type: decision
status: accepted
date: 2026-09-20
audience: developer
---
The `image` role started on ComfyUI v0.36.0, an engine the Stack builds, starts and watches, with one pinned Stable Diffusion 1.5 file that kept the first install small and verifiable. ComfyUI is still a pinned engine, but p64 and p128 now default to other picture models (see [components.md](../components.md)).

## Context
Home asks for pictures at `/v1/images/generations` and should never know which engine draws them. The engine needed the same rules as every other: pinned, checksummed, kept under `data/`, and admitted by the memory governor before it starts.

## Decision
- **Engine.** ComfyUI v0.36.0, from the tag's source tarball (12.5 MB), extracted to `data/engines/comfyui/v0.36.0/`. A pinned `uv` builds a Python 3.12 environment from a hashed requirements file (2,057 hashes, torch 2.13.0).
- **Launch.** Loopback only, with every folder and cache under `data/`, and no manager, API nodes or telemetry.
- **Checkpoint.** Stable Diffusion 1.5, EMA-only `v1-5-pruned-emaonly.safetensors` (4,265,146,304 bytes), licence CreativeML Open RAIL-M.
- **Render.** A render is a job. It runs one text-to-image graph through ComfyUI's own queue and answers in OpenAI's shape. Cancel removes a queued graph or interrupts a running one.
- **Admission.** The render needs 1 GB at 512 by 512, scaled by pixel count, on top of the checkpoint. An engine start the governor queues now waits up to 15 seconds for memory.

## Consequences
The graph rendered a 512 by 512 image in 18.3 s on the p16 laptop, 8 steps. Through the Stack on that busy laptop, the governor refused the render: it needed about 5.2 GB with 7.1 GB free, under the 4 GB margin. We left the margin alone.
The full live pass through the Stack (13b-live) has not run yet. It needs about 2 GB more free memory, or the Studio.

## Alternatives we turned down
- **`segmind/tiny-sd` and `nota-ai/bk-sdm-tiny`.** They ship in the diffusers folder layout across several files, not the single file ComfyUI's plain loader takes.
- **`sd-turbo`.** Its single file is 5.2 GB under a research licence.

## Where to read more
The full working notes are in the [design log](../dev.md), section "The image role: ComfyUI as a managed engine (STACK-13b, 2026-09-20)".
