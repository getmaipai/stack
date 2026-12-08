---
title: "How the Stack works"
type: explanation
audience: developer
status: current
date: 2026-12-08
---

`maipai-stack` is one Bun daemon on loopback port 8770 that runs the engines behind Home. It serves role routes at `/v1/*` and a control API at `/stack/v1/*`, supervises one process per role, and admits every load from measured memory.

## Process and API

The daemon is Bun with Hono, Zod routes through `@hono/zod-openapi`, and SQLite through Drizzle. It binds `127.0.0.1` only. launchd runs it on macOS (`com.maipai.stack`) and `systemd --user` on Linux (`maipai-stack.service`).

Wire shapes (reply headers, event envelope, health item, settings declaration) live in `@maipai/spec`, not here. The OpenAPI file in `docs/api/` is generated.

Every request is authenticated. Home sends `x-maipai-home-token`. The admin page uses a session. Other programs use an `mpk_` app key on the loopback listener, with no Home privileges.

## Roles

A role is a string with a declared wire shape and residency, set in `backend/src/roles.ts`: `chat`, `coding`, `judge`, `router`, `embed`, `rerank`, `vision`, `stt`, `tts`, `wakeword`, `image`, `video`, `music`. The request `model` field carries a role id, or a concrete model id when the caller must name one.

Every reply carries `x-maipai-engine`, `x-maipai-model` and `x-maipai-revision`. All three are `none` when no engine answered, including on a 503.

- An unbound role returns 503 with `{ error, role, state, offline_reason }`, never 404.
- An unknown role or model returns 400 listing the role ids.
- A model with incomplete provenance returns 409 naming the missing fields.

Role state is `notInstalled | installed | loaded | ready | offline`. `ready` holds only while a real request or post-load check succeeded within `READY_TTL_MS` (one hour) and the process reported the expected identity.

## Engines and the supervisor

An engine is `spawned` (pinned build, downloaded, run and restarted by the Stack), `managed` (a sidecar the Stack starts but does not compile, such as Pocket TTS in a pinned `uv` environment), or `url` (a read-only binding to a server the person runs, never started or updated by the Stack).

The supervisor holds one process per role binding. It guards generations so a reload never cuts a request in flight, and probes for a free port before launch. Load timeout is 60 s plus 60 s per GB of model, capped at 20 minutes.

A role is not `ready` until a real completion passes (with `enable_thinking: false`). On exit it restarts the process, records measured memory over the estimate, unloads when idle, and drains on stop. Only a failed health probe retires an engine. A live engine's 5xx passes through unchanged.

## Models and provenance

A model record holds `id`, `roles`, `source`, `revision`, `sha256`, `sizeBytes`, `licence`, `engineRequirements`, `modelPath` and the measured footprint and context. A model is selectable only after its checksum is verified and its licence recorded.

The pull route refuses a request without `url`, `sha256`, `licence` and `revision` before downloading a byte. A corrupt file raises `stored-blob-checksum-mismatch` and is never marked verified. Files use the Hugging Face cache layout under `data/models/hub`.

## Memory admission

The governor alone decides admission for processes the Stack launched. Until a model's first measured load, its peak is the file size times 1.3 (llama-server) or 1.4 (MLX servers).

A load starts when available memory minus the requested peak still leaves the working margin (4, 8, 12 and 20 GB on p16, p32, p64 and p128), and the loaded total stays under the cap. The cap is total memory minus an 8 GB OS margin, or Metal's recommended working set, whichever is smaller.

One generator runs at a time. A request that does not fit queues with a position or is refused with a reason. Three identical refusals raise `admission-refused-repeatedly`. Reserved roles (`chat`, `judge`, `router`, `embed`, `stt`, `tts`, `wakeword`) are never restarted for memory growth. Idle JIT models unload after 600 s, least recently used first under pressure.

## Health and updates

Health is one keyed list. An item has `code`, `severity`, `since`, `cause` and an optional `fix`. Home calls `POST /stack/v1/health/{code}/fix` and the Stack runs the repair.

An engine update stages the verified archive beside the current tag, drains the role (up to 60 s, then SIGTERM, then SIGKILL after 10 s), flips the `current` link, and requires `/health` and the post-load completion to pass before routing. A failed swap relinks the previous tag and raises `failed-swap`. Model updates arrive as a new revision beside the old one, only on Home's call.

## Settings

Every setting is declared once in `backend/src/settings.ts` and served on `GET /stack/v1/settings`. Keys marked `needs_restart` stay pending until the next start.

## Where to go next

- [What the Stack supports](../components.md): engines, models and profiles.
- [Integration contract](../integrations.md): every route, header and event.
- [Decisions](index.md): why each choice was made.
