---
title: "Speech in and out run as two roles, stt on sherpa-onnx and tts on Pocket TTS"
type: decision
status: accepted
date: 2026-09-20
audience: developer
---
The Stack turns speech into text with `stt` on sherpa-onnx and text into speech with `tts` on Pocket TTS. Both are pinned, checksummed engines the Stack starts and watches like any other.

## Context
Home needs a speech-to-text role (`stt`) and a text-to-speech role (`tts`). The robot already runs sherpa-onnx, and Jesse picked Pocket TTS by ear. Both had to follow the Stack's rules: pinned, checksummed, stored under `data/`, memory-governed and identity-checked.

## Decision
- **`stt` runtime.** sherpa-onnx v1.13.8 (Apache 2.0), used through its own Node binding `sherpa-onnx-node` 1.13.8, pinned in `backend/package.json`. A thin worker of ours (`speech-worker --role stt`) loads it and serves the role on loopback. To the supervisor it behaves like `llama-server`: a pid, a port, a health check, restart on exit.
- **`stt` models.** Moonshine tiny English int8 (107.6 MB, MIT) plus the Silero voice activity detector (0.6 MB). Whisper tiny.en (118 MB) and base.en (209 MB) are named alternatives, not pinned.
- **Long files.** Transcription jobs use the Parakeet TDT 0.6B v2 int8 model with Silero. It ran at a real-time factor of 0.059 and 2.8 percent word error on a 57 s clip, measured 2026-11-06.
- **`tts` engine.** Kyutai Pocket TTS 3.1.0 (MIT, CPU only), built as a managed engine by a pinned `uv` 0.12.17 from a hashed requirements file. Jesse's listening tests put its real-time factor at 0.09 to 0.10 against Kokoro's 0.57.
- **Offline engine.** The engine runs with `HF_HUB_OFFLINE=1`. The Stack fetches voices and weights itself, pinned and checksummed, only when a request needs them. Voice cloning is off by default and needs a token.
- **Second voice engine.** The default is Pocket TTS on p16 and p32, Chatterbox Turbo on MLX on p64 (0.45 s to first audio, real-time factor 0.27, 4.8 GB peak), and VoxCPM2 on p128 since the owner's 2026-11-25 lineup. Pocket TTS stays the fallback.

## Consequences
The Mac and the robot run the same speech code at the same version. The runtime version rides the Stack's release, not the engine index. Python and `uv` arrive only as pinned builds, so the first start builds an environment. A crash in the worker takes down one role and nothing else.

## Alternatives we turned down
- **whisper.cpp server.** Upstream ships no Apple server binary. We would own a build and signing pipeline for one platform.
- **MLX Whisper.** Same reason, plus a Python runtime.
- **Kokoro for `tts`.** Jesse found it lacked feel and did not sound lifelike, despite a better benchmark score.

## Where to read more
The full working notes are in the [design log](../dev.md), section "The speech roles: `stt` and `tts`, designed (STACK-94a, 2026-09-20)".
