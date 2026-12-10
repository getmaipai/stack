---
title: "The Stack keeps the core roles warm so the first chat is fast"
type: decision
status: accepted
date: 2026-10-17
audience: developer
---
The Stack loads and primes chat, embed, judge, stt and tts at start, so no person pays the cold load. The cost is memory held all the time.

## Context
On the Mac Studio (M5 Max, 128 GB, a 19.7 GB chat model), the first chat after install took about 23 s to answer "hello". The next reply took 1 s. Every role loaded on its first request: chat took 17 s, embed 14 s, the judge 15 s, one after another. With the files already in the page cache the same loads take 4.6 s, 0.2 s and 1.0 s.

## Decision
`warmUp(trigger)` in `lib/warmup.ts` runs at daemon start, after a model install job, after an engine update, and on `POST /stack/v1/warmup` (Home calls it when setup ends).

- It reads installed roles in `WARM_ORDER`: chat, embed, judge, stt, tts.
- `planWarmSet` keeps those that fit within the model budget less the tier's working margin. A role that does not fit stays on demand, and nothing is evicted for it.
- Each role loads through the normal `getProcess`, so the governor still admits it.
- A short varied prompt with a 48 token reply primes Metal. A one token prime was not enough: a mixture-of-experts model maps weights lazily, and the first real reply ran at 15 tokens/s before settling at 25.
- The setting `stack.runtime.keep_warm` (default on) makes the idle unload skip the warm set while plugged in. On battery the battery idle limit still applies.
- The launchd unit is `ProcessType` Interactive, so the system does not throttle it.
- `GET /stack/v1/warmup` reports state. Home shows a loading role as "getting ready".

## Consequences
After warm-up (30 to 36 s in the background) the first real reply took 3.6 s. A warm 16 token reply takes 0.7 s. The price is the warm set's memory all the time: about 22 GB chat, 6 GB judge and 0.2 GB embed on the Studio. The GPU idles between requests, so a fan-less laptop will notice the memory more than the power.

## Alternatives we turned down
A periodic completion ping. The chat engine has one slot, so a ping would replace the person's cached prompt prefix. The weights stay paged in by being resident, and only the idle rule unloads them.

## Where to read more
The full working notes are in the [design log](../dev.md), section "Keep-warm: no cold start for the first chat (STACK-WARM-01, 2026-10-17)".
