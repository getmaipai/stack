---
title: "How the Stack works"
type: explanation
status: current
date: 2026-12-08
---

The Stack is the engine layer under MaiPai Home. It runs the local AI programs that chat, listen, speak and draw, and gives Home one address for all of them, so your household's AI stays on your own machines.

## What problem it solves

Local AI is a pile of parts. One program runs the chat model. Another turns speech into text. A third turns text into speech. A small model listens for the wake word, and a fourth draws pictures.

Each part starts its own way, keeps its own files, needs its own slice of memory and breaks in its own way. Home should never have to know any of that.

Without the Stack, every product would carry its own copy of that knowledge. A child asking for a picture could then crash the family's chat.

## What it does

The Stack is one background service on the machine Home runs on. It also runs on the robot, where it uses the same configuration and the same API. It owns the processes Home launches to think, listen, speak, embed and generate.

A few terms help here:

- A role is a named job, such as `chat`, `embed`, `stt`, `tts` or `wakeword`. Later roles are `image`, `video` and `music`.
- An engine is a program that does the work, such as llama-server or sherpa-onnx.
- A model is the file of learned data an engine loads.
- A pin fixes an engine build or model file by exact URL, revision and checksum, with its licence recorded.
- A profile is a size class of the machine, set by its memory: p16, p32, p64 or p128.

The Stack sizes the machine and keeps one memory budget across every process it started. It keeps the previous build of each engine so an update can roll back. It reports state honestly: "ready" means a recent request through the public route succeeded with the expected identity. Health is a list of problems, each with one fix.

Today the household chat model is Qwen3 8B on p16 to p64, and Qwen4 on p128. The judge, a small model that checks answers, uses the chat process on p16. From p32 it has its own Qwen3 4B pin and process.

## What it does not do

- It has no interface of its own beyond one local admin page. Home draws the screens.
- It knows no people. Anything that needs to know who is asking belongs to Home.
- It holds no second copy of a Home feature, such as notifications, backups or the privacy page. It declares its facts as data and Home shows them.
- It has no apps, packages or extension system. New engines and models enter only as pinned, recorded entries.
- It does not control other tools such as Ollama or LM Studio. It never starts, stops or updates them.

## The nine design principles

1. Roles, not models: Home asks for a role, and the Stack maps it to an engine and a model.
2. Hosts are engines, never the platform: any engine can be swapped behind one stable contract without changing Home.
3. One caller, Home: the Stack serves Home and nothing else.
4. One residency budget, owned here: sizing, memory pressure, admission and eviction live in the Stack alone.
5. Provenance before selection: source, revision, licence, checksum and engine identity are recorded before a model can be chosen.
6. Honest state, one feed: every reported state comes from a check the Stack ran, and one event feed carries every change.
7. Zero phone-home, with the outbound list as data: the Stack declares every outbound endpoint, and no MaiPai-run service sits in the path.
8. Same shape on every OS, Mac first: only the engine list differs by platform.
9. Measured, not assumed: sizing decisions come from observed process peaks and the kernel's own pressure signal, never from file sizes.

## How a request flows

1. Home sends a request for a role, such as `chat`, to the Stack's one address. The address speaks the OpenAI-shaped format.
2. The Stack maps that role to an engine and a model. Home never names either.
3. The Stack checks that the model file is present and matches its pin, and that the process fits in the memory budget.
4. The engine runs the request, and the Stack supervises it.
5. The answer returns to Home with a header that names the engine and model that produced it.

## Where to go next

- [Decisions](index.md)
- [What the Stack supports](../components.md)
- [Integration contract](../integrations.md)
