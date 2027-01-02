---
title: "Server-driven streaming is a second segment source, not built yet"
type: decision
audience: developer
status: proposed
date: 2027-01-02
---
Summary: The Stack plays only formats that have a plain address. Server-driven streaming (SABR) needs a second source behind the relay: about 1,000 to 1,500 lines of code plus 600 to 900 lines of tests. Nothing is built.

## Context

A player response can carry formats with no address, only one server streaming address. The client then asks that address for media with a binary request that says what it already holds, and reads a multipart binary reply. Today the reader raises `NoPlainAddressError` and records `serverAbrStreamingUrl` in its diagnostics, so the case can be counted from logs.

The relay (`backend/src/youtube/relay.ts`) assumes a known size and byte ranges. Server-driven streaming gives neither up front.

## Decision

Keep ranges as the only source for now. When the count of `serverAbrStreamingUrl` refusals shows real videos that nothing else plays, build the second source:

- A segment source interface with two methods: describe the tracks, and read from a position. The relay calls it and stops knowing about addresses.
- A range source that wraps today's behavior unchanged.
- A streaming source that uses a maintained, pinned library for the binary format rather than our own codec.

## Size estimate

| Part | Source lines | Test lines |
|---|---|---|
| Segment source interface and range source (mostly moved code) | 150 to 250 | 100 to 150 |
| Streaming source: requests, reply parsing, buffered ranges, backoff | 500 to 800 | 300 to 450 |
| Seeking, track choice, token renewal | 200 to 300 | 100 to 200 |
| Relay and route changes, part listing for the library | 150 to 200 | 100 |
| Total | 1,000 to 1,550 | 600 to 900 |

These are estimates from the current file sizes, not a measurement. Fixtures must be hand-written binary frames, which is the slow part.

## Consequences

- Each media request must pass the one limiter and count under the stream cap. Reading inside one long connection would hide requests, so the source sends through the egress door, one request at a time.
- A block stops the source. It does not switch to another client or source to get past it.
- A server-requested wait is obeyed, and no request is sent during it.
- Videos without a plain address stay unplayable until this is built.

## Alternatives we turned down

- Writing our own binary codec: more code to keep current with a format that changes.
- Handing the whole download to the backup program: it cannot serve seeking playback from it.
