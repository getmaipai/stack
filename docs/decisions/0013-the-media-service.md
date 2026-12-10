---
title: "The Stack owns the media tools, and Home never runs ffmpeg or yt-dlp itself"
type: decision
status: accepted
date: 2026-10-17
audience: developer
---
The Stack runs ffprobe, ffmpeg and yt-dlp for Home's media apps. It already pins and checksums downloads, queues jobs and publishes its outbound hosts, so no second copy is needed.

## Context
Home's media apps (Videos, Shows and Films, Music, Podcasts, Books) need ffprobe to read a file's streams, ffmpeg for playable copies, thumbnails, storyboards and preview clips, and yt-dlp to save a link a person chose. The code lives in `backend/src/media/`.

## Decision
- **One lane.** `media.probe`, `media.fetch`, `media.transcode`, `media.preview` and `media.setup` share one idle-priority queue. One job runs at a time and 64 can wait. Every kind has a deadline, and a cancelled or crashed job never blocks the next.
- **Quiet mode.** Four push-back failures in a row from one site (a 429 or a sign-in wall) rest that site for 30 minutes. Background fetches are refused meanwhile. A fetch a person started still runs.
- **Folders.** Home declares the folders the Stack may read and write. Every path is checked after symlinks resolve.
- **Pins.** ffmpeg and ffprobe 8.1.3 from jellyfin-ffmpeg 8.1.3-1 (a GPL build, no nonfree parts). yt-dlp 2026.08.19 from a hashed PyPI requirements file in a `uv` environment.
- **No live video requests.** Nothing in the Stack or its tests contacts YouTube or any video service. Real-tool tests use a localhost fixture server only.

## Consequences
Measured 2026-10-17 on an M-series Mac under load: probe about 52 ms, transcode of a 60 s 720p HEVC clip 25.4 s, preview of that clip 3.2 s, a localhost fetch 1.7 s. First-time install took 108 s for ffmpeg and ffprobe and 31 s for the yt-dlp environment. The Stack's privacy page must list the hosts these tools reach.

## Where to read more
The full working notes are in the [design log](../dev.md), section "The media service (MEDIA-STACK-01, 2026-10-17)".
