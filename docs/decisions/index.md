---
title: "Decisions"
type: reference
status: current
date: 2026-12-08
audience: developer
---
Each page records one choice we made about the Stack: what we chose, why, and what it costs. Start with how the Stack works, then read the decision you need.

## Start here

- [How the Stack works](how-the-stack-works.md): what the Stack is, what it does and what it leaves to Home.

## Models and engines

- [0001: Qwen4 is the only coding model and the p128 chat model](0001-qwen4-only-chat-and-coding.md)
- [0002: Chat uses Qwen3 8B on p16 to p64 and Qwen4 on p128](0002-chat-model-per-tier.md)
- [0003: llama-server is the default chat engine and oMLX is opt-in](0003-llama-server-default-omlx-opt-in.md)
- [0004: mlx-serve is the second chat engine](0004-second-chat-engine-mlx-serve.md)
- [0005: Coding rides the chat lanes instead of running its own model](0005-coding-rides-the-chat-lanes.md) (superseded design)

## Running and updating

- [0006: Every engine and model is pinned and proven to roll back](0006-pin-every-engine-and-model-and-roll-back.md)
- [0007: Memory is admitted from measured use](0007-memory-admission-and-the-shrink-ladder.md)
- [0008: The Stack keeps the core roles warm](0008-keep-warm-so-the-first-chat-is-fast.md)
- [0009: One compiled binary and a checksummed installer](0009-compiled-binary-and-standalone-install.md)

## Voice, pictures and media

- [0010: Speech in and out run as two roles](0010-speech-in-and-out-run-as-two-roles.md)
- [0011: Pictures run on a managed ComfyUI engine](0011-pictures-run-on-a-managed-comfyui-engine.md)
- [0012: One chat process that reads pictures](0012-vision-and-chat-that-reads-pictures.md)
- [0013: The Stack owns the media tools](0013-the-media-service.md)

## The full log

The working notes behind these pages stay in the [design log](../dev.md) on GitHub. They are a record, not a guide.
