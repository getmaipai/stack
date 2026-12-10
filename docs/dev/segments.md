---
type: explanation
audience: developer
---

# Segments: finding and cutting ads

Reference for the Stack's `segments` service: what it does to an audio file, in what order, and the numbers that decide a cut. The HTTP routes and job input are in [integrations.md](../integrations.md) (search "Media segments"). The plan, the measurements and the open questions are in [the ad skip plan](../plans/ad-skip-2026-11-27.md).

## What it does

One job, `media.segments`, takes an episode (a URL or a stored path) and returns a list of segments for that exact file: ads, sponsor reads, self promos and bumpers, each with a start, an end, a confidence and a status. The record is kept by the file's SHA-256, so a second fetch of the same file returns the saved result. A new fetch is a new file and is analysed again, because ad networks insert different ads on each download.

The Stack never knows who is asking. Home keeps subscriptions, per-person settings and every screen.

## Pipeline, in order

1. **Fetch** through the egress door (one download, the user agent the caller names), hash it, keep a copy under `data/segments/media`. The saved record is returned when the hash and pipeline version match.
2. **Probe** with ffprobe. A file with no audio, or longer than 3 hours, fails with a plain message. The length is compared with the feed's stated length (`expectedDurationSec`); within 2 seconds the file is marked `cleanCopy: true`.
3. **Align against a clean copy** when the caller gives `referenceUrl` or `referencePath`. Block cross-correlation of the stitched copy against the clean copy finds each inserted break. About 9 seconds for 73 minutes, no model. Each edge then snaps to the nearest digital silence within 10 seconds (`ALIGN_SNAP_SEC`), because stitched breaks are bracketed by silence.
4. **Transcribe** with Parakeet. Speech spans go to the speech engine three at a time (`TRANSCRIBE_CONCURRENCY`), kept in time order. On a 10 minute sample this runs 2.6 times faster than one span at a time, with the same words.
5. **Detect.** Three sources run:
   - Rules (`detect/heuristics.ts`): phrase and structure patterns. About 17 ms for an episode.
   - The chat model over 600 second windows with 180 seconds of overlap (`detect/llm.ts`). A window the model answers badly is retried once and then skipped, so one bad answer never drops the other windows. Skipped entirely when alignment already found the ads.
   - Bumper cues (`bumper/`): learned jingles and digital silence, per show.
   - When there is no clean copy and the SponsorSieve part is installed, the candidate step below replaces the plain model pass.
6. **Guard** (`core/alignGuard.ts`). Alignment cuts are exact, so no other source may widen one: a rule or model span that overlaps an alignment span keeps only the part outside it, held for review, and a remainder under 10 seconds is dropped. A span only the model found has its confidence capped below the auto threshold, so it is held. Alignment spans merge only with each other.
7. **Decide status** (`core/validate.ts`). Confidence 0.80 or more is `auto`, 0.50 to 0.79 is `held`, below 0.50 is rejected. An ad shorter than 5 seconds, longer than 10 minutes or covering more than 40% of the file is held. A person's confirm or reject is kept.
8. **Store** the record by hash. A correction (`PUT /stack/v1/segments/{sha256}/segments/{id}`) is kept across re-runs.

## Candidate step with SponsorSieve

For audio with no clean copy (baked-in ads, or a host that serves only stitched files).

- **The part.** `sponsorsieve-int8`, a ModernBERT-base token classifier from Hugging Face `Boazcohen/sponsorsieve` at revision `9be56f23d866e4a542977495476d9829dbcb81dc`, Apache-2.0, pinned by checksum. About 154 MB to download, run on the CPU with onnxruntime-web. It is its own part and disk row, installed by Home after the speech models are present, and removable.
- **Candidates** are SponsorSieve spans plus rule spans. A candidate is `auto` only when SponsorSieve scores 0.9 or more and something independent agrees: a rule span overlaps it, or digital silence sits at both of its edges within 10 seconds. Everything else is held.
- **Verify.** The chat model reads each candidate with 60 seconds of context on each side. It may confirm or trim. It never widens a span, never creates one, and a "not an ad" answer holds the candidate instead of deleting it. A trim that leaves under 10 seconds is held.
- **Snap** edges to digital silence within 10 seconds.
- **Not installed.** The pipeline runs rules plus the windowed model, with no error.
- **Cost.** About 48 seconds per 60 minutes in onnxruntime-web, plus about 2 seconds for the model checks.

## Measured results

One SmartLess episode (13 inserted ads in four breaks, 622 seconds), scored against the alignment result, 2026-11-29. Full table and caveats in the plan.

| Method | Recall | Precision |
|---|---|---|
| Rules | 71% | 89% |
| SponsorSieve alone | 89% | 94% |
| Candidate step, all spans | 89% | 95% |
| Candidate step, auto spans only | 53% | 98% |
| Windowed Qwen3-4B | 94% | 78% |

Limits to keep in mind: one episode of one show, all ads inserted, none baked in. The candidate step is only marginally better than SponsorSieve alone. Ten or more labelled episodes across three shows should decide whether it stays.

## Where the code is

| Piece | File |
|---|---|
| Job and stages | `backend/src/segments/service/service.ts` |
| Alignment | `backend/src/segments/align/` |
| Rules, model windows | `backend/src/segments/detect/heuristics.ts`, `detect/llm.ts` |
| Candidate step, SponsorSieve | `backend/src/segments/detect/candidates.ts`, `sponsorSieve.ts`, `sponsorSieveEngine.ts` |
| Guard, snap, status | `backend/src/segments/core/` |
| Parallel transcription | `backend/src/speech/transcriptionJobs.ts` |
