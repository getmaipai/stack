# Changelog

- YT-SYNC-01 (Stack half): add linked YouTube account list paging and confirmed subscribe, like and Watch Later changes through TVHTML5 InnerTube and the service wall.

All notable changes to MaiPai Stack are recorded here. The format is
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [Semantic Versioning](https://semver.org/). Inside Home the Stack
ships with Home's installer and updates with Home's releases. Standalone
use has its own release flow (`scripts/release-stack.sh`), but no release
is published yet. This file tracks what either picks up.

## [Unreleased]

### Added

- YTGAP: YouTube live streams play through the relay (their playlists and parts are read only when asked for, never retried); the uploader's own audio track is marked so an automatic dub is not chosen; members-only, paid and premiere refusals have their own reasons, a premiere with its start time; `/stack/v1/youtube/exits` also counts plays that needed the backup reader.

- YouTube chooses among home and VPN exits by job purpose, tracks per-exit request share and health, and exposes exit status at `GET /stack/v1/youtube/exits` with the same access as egress route reads. Person reads are never paced; save and channel-check work stays background work.

- YT-PARTS-01: yt-dlp and the YouTube token maker are listed Stack parts. They are pinned by checksum, part of a fresh install's recommended set, and removable with every older version.
- Add a routed yt-dlp backup for temporary YouTube read failures, optional skip service lookups, and a supervised token provider.
- Space YouTube API reads by two seconds and ignore harmless sign-in warnings when deciding whether a site asked the Stack to stop.

### Added
- Connect the YouTube reader to the Stack egress door with a route pinned for each reader and service wall reporting for body-level block signals.
- Guard tests against live YouTube, skip-service and third-party video front-end requests, and lint tests and scripts for live service calls.

### Fixed
- Route yt-dlp and its ffmpeg child through the resolved relay, keep relay token fallback within background rights, and avoid service wall strikes for local storage and postprocessing errors.
- Stop media fetches when yt-dlp reports a rate limit, bot check or sign-in wall even when its process exits successfully; private and age-gated videos remain ordinary unavailable results.
- Restore the changelog history removed by be7e8d5e.

### Added
- Add a read-only, injected-fetch YouTube reader with typed results for video, search, channel, playlist, comments and chapters.

### Fixed
- High processor load no longer forces whole-reply speech delivery when recent replies are being made faster than they play.
- The Higgs voice now sends audio while it is making it and reads a voice recording only once, so a spoken reply starts in about 0.6 seconds (before: 1 to 3.5 seconds, the whole sentence first).
- An update that changes an engine's pinned packages now rebuilds that engine when the Stack starts (or at its next use), so security fixes reach computers that already have it.

### Security
- Brotli 1.2.1 for the yt-dlp, music and voice-conversion environments, and Pillow 13.0.0 for ComfyUI, LivePortrait and both LTX 2.5 environments. Music and voice conversion no longer install gradio, which neither engine loads, and move to Pillow 13.0.0 too. Image generation moves to mflux 0.25.0 and Pillow 13.0.0; a computer with the old image engine installs the new one.

### Added
- Speech to text says how sure it is of the words (`text_confidence`, 0 to 1) when the speech model reports it.
- A spoken reply that runs far past what its text could take (some voice models never stop) is now cut off and the engine told to stop. `GET /stack/v1/memory/daily` counts these as `speech_runaways`; the log records the engine and text length, never the words.

### Fixed
- Stop onnxruntime's Python wheel from contacting Microsoft: every Python worker now starts with `ORT_DISABLE_TELEMETRY=1`. Measured 2026-12-26 on the pinned 1.31.0: 5,108 bytes out to Microsoft's OneCollector about 12 s after the first model load without the variable, none with it. The speech engines (sherpa-onnx 1.13.8) and the browser build (onnxruntime-web 1.29.0) do not contain the endpoint.
- Keep the Stack service running after a clean exit with launchd `KeepAlive` and systemd `Restart=always`; intentional stops still use the service manager's stop operation. Guarded invalid process IDs so missing child PIDs cannot signal a process group or the whole user session. Log daemon termination signals and pass through malformed WAV bodies without allocating oversized silence. This also repairs the 2026-12-21 test-run incident where `process.kill(-1, "SIGTERM")` stopped the engine service and desktop.

### Next release
**Voice conversion after speech (2026-12-20).** `POST /v1/audio/speech` can apply an optional pinned Applio RVC converter after any TTS engine renders, with safe fallback to the original audio. The Voice conversion component is optional. See docs/dev/voice-conversion.md.

**Higgs voice engine (2026-12-20).** `stack.voice.engine` accepts `higgs-v3`: Higgs Audio v3 TTS 4B copies a voice from a recording and its words (`voice_text`, required), in its own torch environment, installed from an optional disk row (about 10 GB). The built-in voice entry gains an additive `clips` flag so Home offers recording voices beside any engine that can speak them. See docs/dev/higgs-voice.md.

**Language confidence (2026-12-18).** A live speech reply from the multilingual model now carries `language_confidence`, a number from 0 to 1 next to `detected_language`. It is the share of matched word evidence that points at the winning language, times how much evidence there is, so a one-word reply is low and a full sentence is high. Home switches the reply voice only on a confident read.

**Thing fingerprint (2026-12-18).** `POST /v1/images/things/fingerprint` fingerprints one thing or logo with the same DINOv2 model as a place, from an optional box, so it can be recognized again in memory only; its per minute limit is keyed apart from the camera's place pictures.

**Video splitting (2026-12-17).** `POST /v1/video/split` returns up to 16 pictures at scene changes, the sound track and the duration from an mp4, mov or webm clip, with no model. Nothing about the file is kept.

**Warnings that stayed up after the problem was gone (2026-12-13).** Starting an engine now closes its older "did not come back after a big job" and "using more memory than when it loaded" warnings. A health check can no longer ask to restart video, which has no engine of its own, so it stops reporting "keeps stopping". Chat filling the memory budget it was started with is no longer reported as unaccounted memory, and the Stack now recognizes Splash's Python server as its own.

**Qwen4 only (2026-12-08).** Removed the Flash Next 177B, Huihui Qwen3.6 35B, Qwen3.6 35B, Huihui Qwen3.8 27B and Qwen3.8 27B coding models and their drafts and projectors from the catalog (they are in the retired list, so Tidy frees an upgraded machine's copies), and removed the Home coding mode (`/stack/v1/coding/mode`, `stack.engines.coding.home_mode`) and the Max level of chat and coding. Coding rides Qwen4's chat lanes.


- Memory for AI on the AI and models page is one row per graphics card and one sentence; system memory and the rest sit behind "Details" (pins `@maipai/ui` 0.5.869).

- The AI and models page is simpler: the Memory for AI card shows one sentence and one bar, the per-card detail and "runs on" rows are folded behind "Details", and "Setup for this computer" moves under "More" (pins `@maipai/ui` 0.5.865).

### 0.3.5

- Run on: each feature can be pinned to the internal graphics card, an external card or the processor. The fit solver treats the pin as a constraint, `PUT /stack/v1/roles/{role}/run-on` sets it, changes go on the event feed, and the Location tab has the choice (commons ui 0.5.863, spec 0.1.523).

### Downloads panel

- A Download button on each feature card and at the top of the feature panel when its model is not on disk; the download shows in the Downloads panel at once (pins ui 0.5.862).
- Downloads screen (spec screen `downloads`, kit `StackDownloadsPage`). AI and models shows a Downloads section (and every other admin page a chip, "Downloading 2 of 3, 41%") while a model or engine downloads: file, bytes done of total, speed, time left, Pause or Resume, Stop. New `POST /stack/v1/jobs/{id}/pause` and `/resume`. Pause aborts the transfer and keeps the `.part` file; Resume continues from it with a range request. Stop (`DELETE /stack/v1/jobs/{id}`) now also removes the unfinished model file. Only model downloads can be paused; engine downloads show Stop only.

### 0.3.4

- Downloads: a Downloads panel and screen show every model download with pause, resume and stop, a header chip counts them, and each feature card has a Download button (commons ui 0.5.862, spec 0.1.522).

### 0.3.3

- Fit solver: a discrete graphics card's memory carries no OS reserve (only shared system memory does), and the tier planner plans each card by itself.
- Memory for AI: the AI and models page shows one bar per memory device (each graphics card, system memory) with a slice for every switched-on feature, room kept free for pictures, video and music, and what is free; switching a feature moves the bars at once. The Recommended setup sheet is now those bars plus one line per change (commons ui 0.5.858, spec 0.1.521). Fit solver segments carry the model file size and whether the size was measured; its reason lines use feature names.
- Fit solver: the Stack builds its model plan from the actual devices instead of fixed tiers. It reads each graphics card on its own (internal or external, from the kernel's removable mark), keeps every chat feature on the internal card so an unplug never stops it, and puts picture features on an external card when one is plugged in. `POST /stack/v1/fit-solver/preview` shows the plan, `POST /stack/v1/fit-solver/apply` records it, and a watcher re-plans within 5 seconds of a card appearing or going away, reporting `fit.devices_changed` and `fit.role_moved` on the event feed. The Recommended setup sheet draws one memory bar per card with an unplug toggle (commons ui 0.5.856, spec 0.1.520).
- Hosted browser: Ctrl+A, undo, Shift+Arrow, Ctrl+Backspace and the Mac Cmd versions of them work, and typing is quicker (a key reaches the Stack as a picture in about 25 ms instead of 118; the sound has its own capture process, started only while sound is on).
- Storage: the admin page has a Storage screen (the shared kit page, commons ui 0.5.852, spec 0.1.519) showing what uses each drive, from `GET /stack/v1/storage/usage`.
### 0.3.2

- Needs attention: Home's Settings and the Stack's Health page show the same list through the shared kit page (commons ui 0.5.845, spec 0.1.514).
- Hosted browser: address suggestions from the visited list and common sites.
- Watches: a ready episode whose audio was removed to make room can be retried, and one episode the feed no longer lists can be added from the sent enclosure address and title.

### 0.3.1

- Admin Overview: the This computer area is a grid of separate cards instead of one card with a strip: the machine (cores and alerts), a memory ring, disk free, one card per graphics card (External badge, video memory, temperature and fan bars), temperatures and fans for the processor and cooling, and system updates. A card with no data is left out.

Released as v0.3.0 (2026-11-30).

### Added

- Needs attention registry (NEEDS-ATTENTION-01): disk space, OS updates and restarts, newer Stack, engines and models, stuck downloads, pending settings, Tailscale, network routes and hardware care (alerts, stopped fan, missing eGPU) now feed the Health list, the Overview headline, the sidebar pill and the `health.changed` event. Severity `info` is a quiet "good to know"; `POST /stack/v1/health/{code}/snooze` hides a snoozable item for a day. Plan: `docs/plans/needs-attention-2026-11-30.md`.

### Changed

- Admin Overview: the This computer area is one card: a hero with the machine name and status, tiles for processor, memory and disk, a one-cell-per-device state strip, a Needs attention list, one aligned row per processor and graphics card (External badge for an eGPU, video-memory bar, temperature and fan chips) and an updates pill.
- A warning now counts as needing attention in the headline (it used to need an error).

- Admin page: pages use the full window width (up to 90 rem) instead of a centred 64 rem column, and the scrollbar sits at the window edge.

### Added

- Operating system updates (OS-UPDATES-01): the Stack lists the computer's pending updates (Linux apt with the security count and the restart-needed flag; macOS Software Update on request), with Check now, Apply and a one-line summary on the Overview. `GET /stack/v1/os-updates`, `POST .../check`, `POST .../apply`, `GET .../history`. Reading is local; Check now uses the package manager's own mirrors or Apple (a privacy row); Apply needs `stack.osupdates.apply` (off by default) and the narrow root helper `maipai-osctl` (`hwctl/install-osctl.sh` in the build; two verbs, no reboot) and never restarts the computer. macOS lists only: updates there restart the Mac, so they are installed in System Settings. Release v0.2.6, with the Hugging Face token prompt for gated downloads. Plan: docs/plans/os-updates-2026-11-30.md.
- Update notice on by default: `stack.updates.enabled` now defaults to on, so the Stack reads the public release information (engine and model index, engine releases, its own release; at most every 12 hours) and the admin page shows "Update available: vX" on the Stack version menu entry and on the Overview. The first sighting of a newer Stack release is emitted as `stack.update_available` on the event feed. Nothing installs until the person clicks Update. Turn the setting off and none of these requests are made.
- Hardware care (HW-CARE-01): the Stack reads this computer's temperatures, fans and power, says what it is (a laptop with an eGPU, say) and offers a few bounded controls. Providers: machine, NVIDIA cards (temperature, fan, power, load, power limit), hwmon and thermal zones, the msi-ec laptop controller (fans, Cooler Boost, fan mode, shift mode) and the Razer cooling pad. `GET /stack/v1/care`, `/care/history`, `/care/alerts`, `PUT` and `DELETE /care/controls/{id}`; a Hardware screen (shared kit page, also in Home) and a laptop-and-eGPU line on the Overview. Reading is always on. A change needs the setting `stack.care.management`, the root helper (`hwctl/install-hwctl.sh` in the build), a value inside the control's bounds, and holds for `stack.care.lease_minutes` (15) at most; it also ends when the Stack stops or restarts and the moment any sensor reaches its critical limit. Plan: docs/plans/hardware-care-2026-11-30.md.
- Hosted browser video log: while a viewer has video on, `stack.log` gets one line every 5 s, `browser.video`, with pictures in and out a second, key units, encoder restarts and the data rate (numbers only), and `browser.video.start` names the encoder.
- Hosted browser, real capture times and a steadier source (BROWSER-18): a picture is stamped with the guest browser's own frame time (placed on this computer's clock by the quickest arrival), sound by its packet count (the guest sends four 20 ms packets per read, which all used to share one stamp), key frames come every second (were every 3) and a key frame request restarts the encoder after 400 ms (was 1 s). The guest's pixel density is 1.25 (was 1.5): measured with a 60 fps video in a 1600x1000 pane, 1.5 gave the screencast only 26 pictures a second from one saturated guest core, 1.25 gives 37, 1.0 gives 57, so 30 fps video is possible. Measured with the real video and sound: 29.8 units a second at 7.3 Mbit/s, gaps 34 ms median and 36 ms at the 95th percentile, no stall over 100 ms.
- Hosted browser sound and picture on one clock (BROWSER-17): a video unit now carries the arrival time of the picture it came from (it was stamped when the encoder finished, about 100 ms late) and a sound packet is stamped 40 ms before it reaches the Stack (the capture and Opus buffers), so both mean the same moment and the page can present them together. Pictures are thinned at 28 ms (a 33 ms gap lost to timer jitter sometimes skipped two) and video is capped at 6 Mbit/s. Measured on a real machine with a real VP9 video and sound playing: 17.3 Mbit/s of JPEG became 7.2 Mbit/s, units arrive every 33 ms (95th percentile 36 ms, longest 84 ms, no stall over 100 ms), 50 sound packets a second after a 2.1 s start-up.
- Stack self-update (SELF-UPDATE-01): an opt-in check of the `getmaipai/stack` releases, a Stack version screen (shared kit page, also in Home) with Update and Go back, and `GET /stack/v1/self-update`, `POST .../check`, `.../apply`, `.../rollback`. The update runs the installer's own `update` (checksum, swap, restart, health check, automatic go-back). `release-stack.sh` merges platforms into one `SHA256SUMS` and puts `install.sh` in each tarball.

- Hosted browser video (BROWSER-16): a viewer that can decode H.264 asks for video on the viewer socket (`{"t":"video","on":true}`); the Stack then encodes the screencast with the computer's own ffmpeg (x264, zero latency) and sends numbered access units instead of JPEG pictures, thinned to 30 a second. Measured on a real browser machine with a full-window animation: 24.9 Mbit/s of JPEG became 6.1 Mbit/s of video, about 100 ms from picture to unit, ffmpeg at about 30% of one core. Still pages send nothing. JPEG stays for viewers without H.264 decoding and for computers with no ffmpeg; a page that lost frames asks for a new key frame with `{"t":"keyframe"}`.
- Hosted browser picture (BROWSER-15): the JPEG quality steps down (78, 64, 52, 42) while the picture costs more than 3.5 MB a second and climbs back under 1 MB a second, so moving video is lighter on a slow link and a still page stays sharp.
- Hosted browser sound (BROWSER-14): a viewer can switch sound on; the machine then captures its own audio as Opus and sends it on the viewer socket. Muted by default, and nothing is captured while it is off. The browser image gains `pipewire`, `pipewire-pulse`, `wireplumber`, `pulseaudio-utils` and `opus-tools`.
- Ad finding for podcasts (`media.segments`): alignment edges snap to the digital silence around each break; rule and model spans can no longer widen an alignment cut; a span only the model found is held for review; the model is skipped when alignment already found the ads; a badly answered model window is retried once and skipped; transcription sends speech spans to the engine three at a time (about 2.6 times faster, same words). SponsorSieve is an optional part with a candidate step for audio with no clean copy. Reference: `docs/dev/segments.md`.
- App keys (APP-KEYS-01): an admin makes a named, scoped key on the admin page (Connections) or through `/stack/v1/app-keys`, and any OpenAI-format client sends it as `Authorization: Bearer <key>` to `/v1/chat/completions`, `/v1/responses`, `/v1/audio/transcriptions`, `/v1/audio/speech` and `GET /v1/models`. The key is shown once and stored hashed, revocable, with a last-used time and count; each key has its own rate and at-once limits and all keys together leave room for Home. Home's token path is unchanged. Each use is an `app_key.use` log line, and a throttled or revoked-but-used key raises a health warning.
- One global licence acceptance: `GET` and `POST /stack/v1/licences`. An admin accepts once and every part's licence (current and future) is covered until the terms version changes; the AI and models page shows the accept card (kit ui 0.5.754).

- Preset audit (PRESET-AUDIT-01, 2026-11-22): the uncensored 27B chat model (a part the Stack already serves for chat) is now an offered Standard pick on 64 and 128 GB computers, never the recommended one. The coding model's description says its Max level uses the Max chat model.

### Fixed

- A missing SponsorSieve no longer makes an installed speech model read "not installed" with SponsorSieve's size. SponsorSieve is its own part and its own disk row (`sponsorsieve`, recommended, still installed by default with the speech models), so it can be installed on its own, and the speech row, part state, download size and label come from the speech model alone.

### Changed

- Llama-server concurrency is selected per role. Zero for both a role and the global setting means auto; explicit role settings win over global settings. Auto grows only when marginal slot memory is below the configurable percentage of the one-slot model footprint, capped by the configured maximum and governor admission. The budget route and Resources page report the choice, memory cost, reason and refusal.

- The 128 GB recommended preset is a new lineup (2026-11-27): chat is Qwen3.6 35B Huihui with its draft, the voice is VoxCPM2 (the default engine on that tier), pictures are FLUX 3 Image Klein. Qwen3 8B, Pocket TTS, Chatterbox Turbo (with its parts and de-reverb) and FLUX.2 Klein 4B are left out of that preset only: they stay in the catalog and Custom, and nothing installed is removed. Other tiers are unchanged.
- The recommended model per level on a 128 GB computer (`GET /stack/v1/choices`) now follows that lineup too: chat Standard is Qwen3.6 35B Huihui, pictures are FLUX 3 Image Klein at Standard, Boost and Max, the voice is VoxCPM2 at Standard and its 4-bit version at Reduced. Qwen3 8B, the uncensored 27B, Chatterbox Turbo and Nano, Pocket TTS, FLUX.2 Klein 4B, Qwen-Image, the H3 picture and video models stay picks in Custom. The 64, 32 and 16 GB recommendations are unchanged.
- A model with several sizes (LTX-2.5) now counts as fitting a level when one of its sizes fits, so on a 128 GB hub with the 35B loaded LTX-2.5 is the Standard video model again instead of the H3 video model. The 128 GB profile planner counts the 35B as the resident chat model. FLUX 3 Klein stays the Standard picture model only while the room holds its catalogued 37.4 GB peak (about 62 GB of room); with the 35B loaded the room is about 61 GB, so Standard falls back to the H3 picture model until that peak is measured.
- FLUX 3 Image Klein's picture peak is measured (FLUX3-PEAK-01, 2026-11-27, the Stack's own picture worker, 1024 x 1024 at 16 steps, load included): 33.8 GB, held at 33.9 GB, replacing the 37.4 GB estimate. Standard needs about 56.5 GB of room for it, so on a 128 GB hub with the 35B loaded (about 60.7 GB of room) FLUX 3 Klein is the Standard picture model again. The edit peak is still the estimate.

- LTX-2.5 is off the vetting list (owner, 2026-11-22: it was vetted): it is the recommended Standard and Boost video model on a 128 GB computer, ahead of MiniMax H3, and LTX-2.5 Max stays the Max pick.
- The recommended Standard picture model on a 64 GB computer or bigger is FLUX 3 (the 2026-11-17 owner decision); MiniMax H3-Image stays the Boost pick and is one choice away.
- Home's installer now builds the admin page with the UI package's own shared spec (Home `e5fb717`), so `/admin/` is served again after a Home ship. This entry also gives the Stack a new commit, which makes Home's installer rebuild the Stack once and pick the page up.

- STACK-MODELS-PAGE-02: the admin page's Features and Models screens are one "AI and models" screen, the shared `StackModelsPage` from `@maipai/ui` (pinned at `ui-v0.5.728`, which carries `spec-v0.1.478`), the same page Home renders. A new `admin-ui/src/stackClient.ts` adapts it to `/stack/v1/*` with the session cookie and CSRF header already in `api.ts`. The old `#/features` address still opens it. The setup-for-this-computer table stays as an extra section. The top-bar search finds models by name, version, precision, licence and description with the page's own search, and the Helper's `get_models` now reads `GET /stack/v1/choices`, so it names the same models as the page. `Features.tsx`, `Models.tsx`, the priority helpers and their tests are removed. `scripts/check.sh` now runs the admin page's own tests.
- Admin page look: sidebar categories (Monitor, Set up, Maintain, Assist), an eyebrow over each title, tinted pills, scannable list rows with icon chips for Engines and Health, a search box in the top bar that opens a stronger palette (screens, features, actions with icons and hints), matching empty and loading states, one focus ring and a reduced-motion rule for every animation. Phone: the feature tiles on the Overview no longer run past the right edge. The screenshot script gained the Helper slide-over and the palette, and its Helper demo data follows the current proposal shape.
- The Helper answers in plain words and can act. It reads a question first (tiers, engines and features are told apart, and "what about max" follows the question before), answers from tool results in GB with every number and model name checked against them, and turns a command into one typed proposal. A proposal is a card in the chat with one sentence, each value from and to, Confirm and Cancel. `POST /stack/v1/helper/actions/{id}/confirm` runs only the stored proposal and refuses an unknown, expired, used or edited one; every step is audited. It replaces the approve and deny routes. New actions: change a feature's priority and apply the recommended profile. The Helper opens from a button at the top right and `Cmd+/` on every screen, and keeps the chat when closed. A 43-question answer eval with a held-out set is in `docs/helper-bench.md`.
- Public README, user docs (`docs/user/`), developer docs for the admin API, the Helper and the installer (`docs/dev/`), and `scripts/make-admin-screenshots.sh`, which writes the admin page screenshots (every screen, desktop and 375 px, light and dark) from a scratch Stack to `docs/images/admin/` (ADMIN-11). The admin page now says "3 hours ago" instead of "3 h ago", and a Health card puts its fix button under the text on a phone.
- Optional Max chat model on Splash: Huihui Qwen3.8 Flash Next 177B (UD-IQ4_XS, three-part GGUF, 93.7 GB) with its DFlash2 draft, on p128 only. A split model is one pinned directory model of verified parts; the Splash memory budget counts only the weights it keeps in memory. A Max chat candidate listed after Ornith, never recommended, runs alone. Files already on the disk at the pinned hashes are adopted without a download (`docs/dev/moe-chat-trial.md`).
- The installed Huihui 35B (with its draft) now appears in the chat role's `models` list and loads through the model load route, like the dense 27B. It is still optional: no tier binds it and no recommendation changes. Before, Home's chooser got a 404 for it.
- The Huihui Qwen3.6-35B-A3B chat model is now pickable at Standard on p64 and p128 in the tier chooser (Settings, AI and models). It sits after the other Standard candidates, so no recommendation changes. Home's "load this model" for it now picks Splash before the choice is stored.
- Optional chat model: Huihui Qwen3.6-35B-A3B abliterated Q4_K_M, served by Splash with its DFlash2 draft (measured 21 GB at 32k context, first token about 5x faster than the dense 27B on a 5.5k-token prompt). An admin installs it on purpose (an optional row on p64 and p128) and chooses it with `stack.engines.chat.model`; when it is the stored choice, `auto` picks Splash. The install fetches the target and the draft, then runs Splash's own model preparation (re-run when a pin changes, cleaned on removal), and the launch passes Splash the verified GGUF and the draft folder. No tier binds it and the default chat model and engine are unchanged. See docs/dev/moe-chat-trial.md.

- VF-SWAPCHECK-01 (verify mode, rewritten): a delivered file from another tool is judged one frame at a time (about 1 GB at 1080x1920 for 239 frames, it was about 9 GB), a standard range or matrix conversion is recognized by name next to the near-identity bound, the tool's own chroma resampling is one of a short named list of ffmpeg scaler settings tried in turn (a clip passes only when one setting explains every outside difference), and a region grown by its margin uses one distance pass instead of a huge dilation (a 10 s clip about 1 to 4 minutes instead of about 10).
- VF-PROMPT-01 (wiring, spec 0.1.446): the generic clip door writes the prompt through the pack's prompt writer when the pack's clip recipe declares one (H3: the official sectioned format; LTX Max: one paragraph), from the typed request: `description`, structured `dialogue`, whether a start or end picture was sent, and the new optional `look` paragraph. The writer id, version and hints go to the job as `prompt_writer` and `prompt_hints` and into the receipt's `prompt` object (`writer`, `hints`); the receipt still holds only the prompt's byte count and hash. A clip whose words cannot be written (every sentence a negation, or no words at all) is a plain 422 `invalid_request`. A pack with no writer line, and the legacy door, are unchanged.
- VF-PROMPT-01 (part 1): `video/promptWriter.ts`, a pure per-engine clip prompt writer driven by the `writer:`, `delivery:`, `lead_in:` and `soundscape:` lines in a pack's `recipes/clip.md`. `h3-sectioned` writes MiniMax's official format (the first-frame or first-and-last-frame instruction line, `integrated_multimodal_description`, `overall_soundscape`, `non_diegetic_music`, dialogue as `<d>[English] line</d>` with a stable speaker id outside the tags); `ltx-paragraph` writes one flowing paragraph with the line in quotes. Sentences of the description (and of a film's look paragraph) that carry a negation are removed and counted as a hint; spoken lines are never touched; the look is repeated byte for byte in every shot; the receipt hint `start_picture_mouth_closed_advised` marks an H3 clip that opens on speech from a start picture. Not wired into the job yet.
- VF-FINISH-01 (wiring): a clip's finish is the `finish` list of the recipe the pack declared for its level and size (`video/recipeFinish.ts`, run by `deliverClip`). LTX Max HD crops 1920x1088 to 1920x1080 and sharpens luma; H3 quality enlarges (the media upscale op) and mutes then fades in the first 130 ms of sound. Each step is a receipt `finish` entry (operation, sizes, ok, code); a step that does not fit the clip (`not_applicable`) or is not built (`not_supported`) is recorded, never dropped; the native file is kept and a failed step leaves the delivered file as it was.
- VF-DOOR-01 (Stack half): the generic `clip` door maps `level` to the job tier (Boost and Max are admitted, governed and classed as such; Standard keeps the untiered admission), passes the household quiet window (`quiet_seconds`, `quiet_max_wait_seconds`, spec 0.1.434) and answers with the job id at once when the caller will not wait (`wait` 0). No negative words and no LoRA fields: wording is the pack's and looks are style ids.
- VF-FINISH-01 (part 1): `video/finish.ts` runs a level recipe's typed `finish` steps (spec 0.1.433 adds `crop` and `audio_lead_in`) on a copy of the delivered clip with ffmpeg: a centered crop that applies only at the exact size it was measured at (LTX Max 1920x1088 to 1920x1080), a luma-only sharpen, and an audio lead-in that silences the first part of a clip's sound and fades it in. The source frame rate is kept, the engine's file is never touched, and a result that is not what the steps imply is deleted so the clip stays as made. Not wired into the job runner yet: it waits for the profile rows that carry the steps.
- VF-RECEIPT-01: every video job (generate, swap, ingredients, extend, retake, restyle) writes a receipt beside its result and serves it at `GET /v1/videos/generations/{job}/receipt.json`, on the same owner-only guards as the clip (adult results stay hidden from a caller without the full view). It holds the runtime and its revision, the model build, quantization, the steps and schedule that ran, the adapter and strength, each input as a role and a hash (never a file name), the requested size, the native file and the delivered file each probed from the file itself, the finish that ran (operation, from size, to size, ok), the seed, phase times, peak memory, and the prompt as a byte count and a hash (never its text). It is part of the owner's record (rule 6a): no log, status answer, event or admin view carries it. The shape is the spec's `StackVideoReceipt` (`@maipai/spec` 0.1.428); `made_with.receipt` on a generic-door clip or swap result names it by job id. The video entries gain optional `receipt_url`, `native` (true size, `kept`) and `delivered_is`; nothing existing changes.
- The model's file is never rewritten in place any more. The LTX messaging-ready copy and the H3 finish are made from a kept `native.mp4`, and `video.mp4` (the file Home downloads today) stays the delivered one. A failed copy or finish leaves the native bytes as `video.mp4`. The H3 reply is read from the file, and the H3 poster is cut again after the finish. Disk cleanup of the extra `native.mp4` follows DISK-GUARD-04 (it lives with its result under `data/video/results/<job>/`, swept with it).
- Swap results tell the truth: mode `swap`, the real byte counts and the sound of the delivered file; `made_with.sound` is whether the source has a sound track.

- VF-ROLES-01 (accept and ignore safely): the generic door's `clip` request now accepts the spec's `inputs` (typed roles), `dialogue` and `intent` (`@maipai/spec` 0.1.431). The inputs are read, hashed and recorded in the receipt by role; nothing acts on them yet and the dialogue and intent change nothing (the capability and route rows do that). An input that cannot be read is refused plainly, never dropped. `start_picture` and `end_picture` still mean the opening and closing frames.

### Changed
- The llama-server engine pin moves from build b10797 to llama.cpp b12589 (macOS arm64 asset 16,569,293 bytes, sha256 711006321bbac464624da19f2333b49e8e0d5e6aa75c867b5323d88818abff2f, matching the GitHub release digest; the Windows CUDA 12.4 entry follows to b12589 with the release digest, not yet verified on Windows). Every flag the Stack passes (chat, judge, embed, vision, coding) is present in b12589 `--help`. A scratch run of the judge launch (Qwen3-4B Q4_K_M) and the embed launch (nomic-embed-text v1.5) answered a chat completion and a 768-dimension embedding, and `/props` reports `b12589-6f5c9ad21`. `llama-server --version` now prints `version: 1.0.0-dev (build 12589, ...)` with no `b` prefix, so a script that greps the version text for the tag must match `build 12589`. The Linux CUDA entry stays at b11476.

- Video results are kept for 24 hours and the newest 120 (was 24), so a film's first shots keep their native files and receipts until the cut.

### Removed

- The Ornith 1.5 122B coding model and its DFlash2 draft are retired (owner decision, 2026-11-21): out of the catalog, the part rows, the tier tables, the disk plan, the Helper's eval set and the coding-mode fallback. Home's coding mode now falls back to Qwen3.8 27B, the everyday coding model, when Flash Next is not installed; Flash Next is the Max chat and Max coding model. On start the Stack drops any leftover record of them, resets a saved chat model choice that names one (with a plain notice in the log), and removes Splash's layout of them; Tidy then lists and removes their folders (about 65 GB), exempt from the unknown-folder size limit. The Stack refuses to install them again.
- The Muse Glimmer 30B chat family and the Qwen3 1.7B chat models (owner decision 2026-11-17). Parts removed: `muse-glimmer-30b-q4-k-xl`, `muse-glimmer-30b-q4-k-m`, `muse-glimmer-30b-mlx-4bit`, the Muse picture projector `muse-glimmer-30b-mmproj-q4-k-m`, `qwen3-1.7b-q8-0` and `qwen3-1.7b-mlx-4bit` (nothing selected the MLX one). Ported first: every profile (p16, p32, p64, p128) now binds the Qwen3 8B as its recommended Standard chat model, the highest-priority chat part left that is cleared for Standard (Boost chat stays the Qwen3.8 27B; the abliterated Qwen3.8 27B is not a default); the first-run plan has no separate small starter chat (the chat model is the starter); the oMLX opt-in builds its environment and runs whichever MLX chat model an admin installed, since no MLX chat model is pinned, so the optional oMLX disk-plan row and its download are gone; the disk plan, measured data, tier slots, part table, catalog, tests and docs follow. An install that still has the old files or records boots: the parts leave the lists and plans, the records and any stored choice are left as they are, and nothing is deleted.

### Added

- DISK-GUARD-02: per-volume disk state and hysteretic admission, a disk status route with selected-model missing-file reports, and safer tidy blockers.
- MODELPACK-STACK-01 (first slice): model packs. A pack folder `backend/src/packs/<part-id>/` (`model-pack.json` plus `recipes/<job>.md`) holds one model's limits, peaks, capabilities and recipes as data, validated against `@maipai/spec` `StackModelPack` (pin spec-v0.1.423) when the Stack starts; a pack that does not validate, names an unknown part or lacks a recipe stops the Stack with the folder and the fix. First packs: the two picture models. A parity test ties each pack to today's picture family table, and a shrinking-baseline test (rule E8) fails when a model name appears in a new place outside a pack.
- MODELPACK-STACK-01 (video slice): packs for the LTX-2.5 Standard and Boost model, the LTX-2.5 Max model (clip and the sheet clip) and the MiniMax H3 video model, with the settled H3 recipe notes. Parity tests tie them to the LTX measured tables; a test fails if a pack widens its part's audience.
- MODELPACK-JOBS-01 (catalog read): `GET /stack/v1/jobs/catalog?audience=adult|minor`, what can be made here now, for the eight generic jobs. A view over the packs, the parts list and the household's order: it starts nothing. The adult catalog gives `available`, the part that would serve each job, limits, a plain `why_not` and `alternatives`; the minor catalog lists only jobs a part in the minor's list serves, with neutral labels, no reason and no alternative, ordered by the shipped priority and never the household's order.
- MODELPACK-JOBS-01 (request planner): `planMake` picks the part for one generic job request (the named part if it serves the job and is ready, else the first ready one in the audience's order; exact words skip any part that cannot spell) and checks the inputs against the pack's limits, with the spec's refusals: `not_on_this_model` (the line names what can do it; a minor's names no model and offers none), `too_many_references`, `too_long`, `shape_not_served`, `level_not_served`. Not yet reachable from a route; the dispatch to the existing runners is the next slice.
- MODELPACK-JOBS-01 (picture dispatch): `POST /stack/v1/jobs/make` serves the `picture` job through the existing picture route: the part and pixel size come from the model's pack, the prompt is filled from the pack's recipe (a recipe file now splits into the base template, a words addendum used only with exact words, and a note that is never sent), and the result is the spec's `StackMakeResult` with `made_with`. Refusals are the spec's, with 409. The catalog lists only wired jobs as available, so it never claims a job that cannot run yet; picture is the first wired job.
- MODELPACK-JOBS-01 (clip dispatch): the generic make route also serves the `clip` job (text to video) through the existing video route, with the pack's part, pixel size, seconds and recipe, and `made_with` carrying the seconds and whether it has sound. A clip that starts or ends on a picture is refused with a plain line until picture ids are resolved through this door.

### Added
- PARTS-STACK-01: define every component part name, description, neutral label, priority, and age scope once in `backend/src/lib/parts.ts`; component, tier, and disk plan labels now read from that table. Export pinned part metadata in the `StackPart` spec shape, mark speech-generating video parts adult-only, and keep the child video label neutral. Bump `@maipai/spec` to `spec-v0.1.411`.
- `media.check` decodes a video once at 256 pixels wide and returns sampled luma, frame difference and Laplacian sharpness series; optional block matched global motion is available with `flow: true`.
- STACK-ANIMATED-01: `POST /v1/videos/animated` makes a looped GIF or animated WebP from an mp4, statelessly, with bounded size, frame rate and duration.
- INGREDIENTS-01: add `POST /v1/videos/ingredients` (multipart: one or two 768x448 PNG `sheet` files, `prompt`, `seconds` 4 to 8, optional `seed`, `audience`, `timeout_ms`) for the installed LTX 2.5 Ingredients IC-LoRA. Max only, 768x448, model-made sound, restyle admission; 409 `ic_lora_missing` when the adapter is not in the video style library. Worker op `ic_lora` takes `reference_sheets`.
- IC-LORA-01: add `POST /v1/videos/restyle` for an installed IC-LoRA id, a finished video job or declared media path, a prompt, strength 0–2 and source/edge conditioning. Max only, 1024x576, at most 10 seconds; keeps source audio, admits at the measured 81.4 GB footprint plus 5% headroom, and returns the normal video and poster result shape. No GPU run included.
- `media.tts`: a batch speech job (up to 400 lines in, one WAV per line with its duration and sha256 out) for Home's made shows (TALENT-03).
- `media.mix`: an audio timeline job (up to 400 tracks with offsets, gains, fades, ducking, loudness, chapters; m4a or wav out), the audio sibling of `media.edit` (TALENT-03).
- SPATIAL-07: `spatial_sound` puts non-speech sound where its visible source is, only when the clip's own audio did not already do it. New optional `side: "left"|"right"` (override only), new reason `already_spatial` ("This clip's sound already moves with the picture, so it is unchanged.") and a `sources[]` field in `spatial`. Gate on the audio (correlation 0.98 or more and not already leaning to one side: dual mono, pan; correlation under 0.98 with a per-0.5 s balance range of 0.5 or more: already spatial, leave alone; between: leave alone); the speech lines are unchanged and are skipped only when the native balance ranges by 0.5 or more and correlates with the person track. Sources: a travelling person (box centre), train/car/bus/truck/boat (Look `all` vocabulary through `lookFrames`, leading box edge), a fixed impact (dominant-motion region at each energy onset, still or slow camera only). `lookFrames` gains an optional `vocabulary` argument. No new model, no network, no frame kept. See `docs/integrations.md`.
- SPATIAL-02 and SPATIAL-03: `{ op: "spatial_sound", surround?: boolean }` in `media.edit` gives a finished clip sound that follows who is talking on screen. Look gets one in-process batch entry (`lookFrames`: person boxes only, no per-minute counter, no camera memory, same worker and heavy-gate pause), and `media/spatialTrack.ts` samples 4 frames a second, smooths (median of 5, 0.6 a second, hold 1.5 s then glide), assigns a position to each Silero speech span and centres the dialog when two or more people are in view or nobody is found (cartoons come back as unchanged stereo with a plain line). `media/spatialRender.ts` builds the mid/side render (balanced expression tree, since ffmpeg nests about 100 levels at most; a script file past 24,000 characters); the picture is copied, metadata kept, no `-shortest`. With `surround` the job also writes a 5.1 E-AC-3 file beside the result and returns both in `files[]`. Measured: pan-left tone L minus R +14.1 dB, pan-right -6.5 dB, balance within 0.002 of the formula; the real Look model placed the bench clip's talker at -0.75. See `docs/integrations.md`.
- IMG-SEGMENT-01: `POST /v1/images/edits` supports `operation=segment` with SAM 2.1 small, a pixel box and up to 16 positive or negative points, and returns a grayscale mask PNG plus its `area` fraction. Inputs are limited to 12 megapixels and 4096 pixels on the long side; it reuses the video cutout admission and worker.
- LTXD-23: a LoRA made for LTX 2.3 (style, character, motion or other; never a video model) can now be uploaded, installed or moved to `base_model: "ltx-2.3"`. It enters with `tested_on_25: null` (so `untested_on_25` is true) and runs on a 2.5 clip with the existing warning. A base change clears the mark. The 2.3 video model stays retired, and a file whose own `ss_ltx_version` contradicts the declared base is still refused. An LTX file with no declared base and no version field now gets a plain 422: "Say whether this LTX style was made for LTX 2.5 or LTX 2.3."
- LTXD-18B: an LTX-2.3 style on an LTX-2.5 clip is a warning, not a refusal (a bench clip showed the Claymation 2.3 file changing a 2.5 Max clip cleanly; googlyeyes did nothing). Each 2.3 record carries `tested_on_25` (`tested`, `no_effect`, null; set with `PATCH /stack/v1/video/loras/{id}`) and a derived `untested_on_25`. A clip naming an untested or tested 2.3 style runs and the reply carries `lora_warnings`; a `no_effect` style is refused 422 `lora_no_effect` with the next step. Wan, 2.5-on-2.3 and unknown bases, new 2.3 uploads and a contradicting `ss_ltx_version` are unchanged (`wrong_base_model`).
- VIDEO-MASK-01: optional SAM 2.1 small (`mask`, Apache-2.0 code and weights) enables `{ op: "cutout" }` in `media.edit`: one point or a box tracks a subject through a clip, then composites it over a color, blurred background or transparent WebM. Limited to 60 seconds and 1920 pixels wide; tracking measured about 5.5 fps on MPS at a 4.9 GB peak.
- Media title cards, credits and captions use cinematic ASS typography with installed serif and small caps families, fitted title sizing, tracked titles, a fine rule and two-column rolling credits. Existing drawtext rendering remains the fallback when those fonts are unavailable.

- TIDY-01: catalog components can name successors with `superseded_by`; the Stack exposes a dry-run tidy plan and safe tidy action for replaced components, orphan model folders and stale partial downloads. The existing storage sweep runs tidy after blob pruning. The retired LTX-2.3 files are no longer in the catalog, and TIDY-01 finds their folders as orphans after its grace period.

### Changed

- SPLASH-1.7.0: both Splash pins (`splash-chat`, `splash` for coding) move from 1.6.1 to 1.7.0, the vendor's GitHub release (archive `splash-1.7.0-arm64-macos26.tar.gz`, sha256 `5cbb1a6708443383c08262bca7c3d8261109caf74238fdafca063435074b586d`, 79,885,047 bytes; downloaded and hashed here, and equal to the release's own `.sha256` asset; layout unchanged, `engine/splash` and `install/launcher.py` present). The release notes and a diff of `serve_options.py` show every flag the Stack passes still exists, and the floors are unchanged (Apple M3 or newer, macOS 26.4, 36 GB). What changes for a person: persistent caches start cold once; the first start of a model on each Splash or macOS version measures its decode steps (11 s against 1 s later on a 48 GB M5 Pro, inside the Stack's load timeout); the memory plan counts prompt lookup's index, so a request's KV holds 1% to 2% fewer tokens; greedy and seeded outputs can differ run to run under the default `--verify-rows auto`. Not proven here: a real install and a real coding request through 1.7.0 need the owner's Mac.
- ENGINESPEC-STACK-01: Splash's own knowledge (memory floor, chip generation, macOS floor, the tiers it serves coding on, default reasoning effort) is data in `backend/src/engines/splash/engine.json`, validated by `engines/splash/spec.ts` when the Stack starts (a broken file stops it, as a broken model pack does); `lib/splash.ts` reads it and keeps its exported constant names. Behavior is unchanged, and `tests/splashSpec.test.ts` ties the file to the old values.
- Speech: the MLX voice server streams in 0.6 s chunks (15 tokens) instead of 1.0 s (25), which cut first audio for a short sentence from 0.52 s to 0.22 s on the live box. `MAIPAI_TTS_STREAM_INTERVAL_SECONDS` overrides it (clamped to 0.4..2.0; invalid values keep 0.6), so rollback is one environment variable. The server script is rewritten at every engine launch, so it takes effect when a Stack containing it starts the engine; no engine version or hash bump.
- Speech: the MLX voice server streams a 15-token first chunk (the default since 2026-11-21, accepted in live listening; 25 was the earlier default) then 50-token chunks, so there are fewer joins than the old fixed 1.0 s chunks. `MAIPAI_TTS_FIRST_CHUNK_TOKENS` (10..25) and `MAIPAI_TTS_LATER_CHUNK_TOKENS` (15..100) override; `MAIPAI_TTS_FIXED_INTERVAL=1` restores the fixed `MAIPAI_TTS_STREAM_INTERVAL_SECONDS` chunks. If the installed mlx-audio streaming loop differs from 0.5.9, the server logs one line and keeps the fixed interval.
- SPLASH-1.6.1: both Splash pins (`splash-chat`, `splash` for coding) move from 1.6.0 to 1.6.1 (archive sha256 `0ed408a781f951a13ff58bed95c9e8c1d1dc67ab9d649fcaf365972b6720ce6c`, 78,670,846 bytes, verified by download; layout unchanged). The engine now exits with status 69 when it stops for good (1.6.0 stayed up answering 500); the Stack already treats any exit as a crash and self-heal restarts it (test added). The first start can spend about 56 s warming GPU programs on an M5 Max (6 to 15 s after), inside the Stack's load timeout (60 s plus 60 s per GB of model). Launch args are unchanged, so `--activations auto` (the 1.6.1 default) applies: on M5 and later it rounds some activations to INT8, so outputs can differ slightly from 1.6.0.
- SPLASH-1.6.0: both Splash pins (`splash-chat`, `splash` for coding) move from the vendor 1.4.1 release to 1.6.0 (archive sha256 `da3aef0a581491b0eb4c1168bda07f520e5ca8368764abff426d95ac1c77e5c4`, the GitHub release asset digest, matching the release's `SHA256SUMS`). The pinned Qwen3.8-27B GGUFs (UD-Q4_K_M for coding, Huihui UD-IQ4_XS for chat) pass 1.6.0's stricter GGUF screening. Splash 1.6.0 answers 400 to a Messages `stop_sequences` that is a single string, so the coding Messages wire now turns a string into a one-item array and drops whitespace-only items (`normalizeStopSequences`). Measured numbers against 1.4.1: `docs/plans/splash-1-6-0-bench-2026-11-06.md`. Not shipped to the live Stack by this change.

- Retired the LTX-2.3 Detailed video model by owner decision because LTX-2.5 replaces it. New installs and upgrades no longer plan its 74 GB weights or Gemma encoder. A machine that still has the component sees it absent from the catalog; TIDY-01 offers its folder as an orphan after the grace period, or an admin can remove it from Components. Requests naming `detailed` or the old model get 422 with `Use ltx25-q8 or ltx25-max`. `GET /stack/v1/video` retains `qualities.detailed` as deprecated, unavailable and uninstalled for older Home versions.

- Qwen-Image 20B is installable (INSTALL-EVERYTHING-01): the mflux community's 8-bit Qwen-Image 2512 build (36.1 GB, Apache-2.0, pinned to a revision with every file's sha256) is a picture family `qwen-image-2512-q8` (p128 only, no edits, 30 steps by default, loaded as is with no quantize step), a component of the same id (`pictures-qwen` install-plan row, optional), accepted as `model` on `POST /v1/images/generations` and listed by `GET /stack/v1/image`. It was the Max picture slot with no way to install it.

- ERNIE-Image-Turbo is a component (INSTALL-EVERYTHING-01): `GET /stack/v1/components` lists `ernie-image-turbo` (group pictures, p64 and p128), so it installs and uninstalls from the component list like Z-Image-Turbo and is sized by its `pictures-ernie` install-plan row. It was only reachable through the Setup plan before.

- The memory watchdog gives up the running video, picture or music job last. At CRITICAL it first unloads idle workers, evicts the idle judge and, when nobody is using chat, puts chat on the smaller Reduced model; it re-reads the pressure and cancels the running job only if it is still critical. A person who is chatting keeps the full model. Reduced that the watchdog entered is left again after a minute at normal (MEM-LADDER-01). Pure `criticalStep` with a table test.

### Added
- `POST /v1/audio/align` takes optional `from_s` and `to_s` (a window of at most 4 minutes): only that window is decoded and aligned, returned word times are on the original file's clock, the reply adds `data.window`, and memory admission follows the window length (2.1 GB + 0.046 GB per second, 3.8 GB floor, 11.1 GB cap) instead of a fixed 11.1 GB. Without them nothing changes.
- MUSIC-GEN-20b: `POST /v1/audio/align` times known lyrics against a song and returns one `{ t, end, text }` per word, with `aligned_words`, `total_words` and a `line_starts` index (the `align` engine: torch and torchaudio 2.10.0 in its own uv environment, torchaudio's MMS forced aligner pinned by sha256 as the optional component `mms-fa-align`, 1.26 GB, CC-BY-NC-4.0). Same provenance, size and queue rules as stems; the timings stay in memory and no lyric word reaches a log line or an error message (`backend/src/align/`, `backend/src/routes/align.ts`).
- STYLES-00: Picture LoRA URL installs now use the shared video and image downloader with Civitai support, token scoping, redirect checks, resume, safetensors validation, sha256 verification and duplicate checks. Existing Hugging Face request bodies still read licence and tags from the repository card.
- VIDEO-LORA-06: `POST /stack/v1/video/loras/install` starts a `video.lora.install` job that downloads a LoRA from Hugging Face or Civitai into the video library (`backend/src/video/loraInstall.ts`). HTTPS only, a host allow list checked on every redirect hop, the key or token sent only to the site's own host (a CDN hop gets none) and never kept, a `.part` file that resumes with `Range` after an interruption and is removed when the file is refused, the safetensors header read before acceptance, the sha256 computed on receipt and compared with the source's, a 4 GB cap from `Content-Length` and from the bytes received, a duplicate by hash answered with the existing id (409 `duplicate_lora` before a download when the hash is known), one download at a time. The job reports bytes only and is named "a style", so an adult-only style is never named on the progress strip. New privacy row `video-lora-install`. Trash and restore (30 days) are not part of this change.

- LoRAs on the LTX-2.5 Max video engine (VIDEO-LORA-05): `loras: [{ id, strength? }]` on `POST /v1/videos/generations` with `model` `ltx25-max` (at most 2, strength 0 to 2). A third base, `ltx-2.5`, joins `wan2.2-ti2v-5b` in the LoRA library. An LTX file's version cannot be read from its tensors, so Home declares it (`base_model` on `POST /stack/v1/video/loras`), and the file can only contradict it. The legacy `ltx-2.3` value remains readable for old manifests, but new imports and edits using it are refused because that model was retired. The runtime ignores every tensor it cannot map without an error (a kohya file changes nothing), so the Stack reads the header and refuses a file with no `lora_A`/`lora_B` pair as 422 `lora_keys_unsupported` (at import, at request time and in the worker), checks the file against the installed pack's own transformer (no layer fits: `lora_keys_unsupported`; wrong sizes: `wrong_base_model`), and still refuses a file for another base and an adult-only file on an all-ages request (`lora_not_allowed`). The worker sets `LTX2_LORA_MODE` before it builds the pipeline and hands the runtime `_pending_loras` (what `--lora PATH STRENGTH` does): Max is fused (no extra memory); admission adds file bytes x 1.1 for unfused and nothing for fused. `GET /stack/v1/video` reports `qualities.ltx25.loras` and `qualities.ltx25max.loras` (`supported`, `max`, `max_strength`, `mode`, `admit_factor`, `runtime`, `base_models`, `reason`) and `negative_prompt: "none"`. Standard and Boost stay `lora_unsupported` (reported `supported: false` with the reason): the pinned fork has the fusing hook but no unfused mode and writes float32 scales when it fuses a q8 layer, and no clip with a LoRA has been measured on it. The LoRA file cap is 4 GB. The new 422 codes are `lora_keys_unsupported` and `lora_too_large`.

- A video job the memory watchdog stops ends with the distinct code `memory_cancelled` (state `cancelled`, or `failed` for a Max job), so Home can tell it from a person's Stop, a worker crash and a refusal at submit (additive; Home starts the job again by itself).

- Adult jobs are redacted by default (ADULT-LOCK-04). A picture, video or generic job made with `audience: "adult"` is reported as state and progress only in the job list, job detail, `job.progress` and `job.done` events, the picture and video status routes and every preview and result file; Home asks for the full view per request with `x-maipai-view: full` and `x-maipai-home-token` (the credential in `data/keys/home-view-token`, or `STACK_HOME_VIEW_TOKEN`). A full-view ask without the credential is refused with 403 `full_view_forbidden` on every route. Home must send the full-view headers wherever it fetches an adult clip, picture, preview or status (HOME-ADULT-LOCK-03), because the standard view no longer serves those files. Detail in docs/integrations.md.

### Fixed

- The messaging copy no longer cuts the picture to the length of the model's sound: `-shortest` is used only to end the silent track a clip did not have, so a 121-frame clip stays 121 frames (it came out 118 whenever the sound was a little shorter than the picture).
- Admission now counts the picture encoder for a LTX-2.5 clip that starts from a picture (VIDEO-PICTURE-ADMIT-01). Measured on the M5 Max (OS footprint, one clip each): Max 1024x576 10 s reads 58.6 GB from a picture against 48.6 GB from words, so the Stack reserves 61.5 GB (58.6 plus 5 percent, under the 64 GB cap) instead of 51 GB; Standard 512x256 reads 39.7 GB at 10 s and 27.1 GB at 5 s (was 39.4 and 25.3), Boost 640x320 and 768x448 read no more than their words-only 32.4 and 45.8 GB. An end picture changed no figure by more than 0.8 GB. `GET /stack/v1/video` adds `peak_gb_picture` and `short_peak_gb_picture` to every `qualities.ltx25.profiles` row and `peak_gb_picture`, `admit_gb_picture` and `short_peak_gb_picture` to the `qualities.ltx25max.profiles` row, and the progress estimate of a clip from a picture learns from picture clips only.
- A Max job held in its window no longer says "Waiting for running jobs to finish" when nothing is running (MAX-WAIT-REASON-01). The governor records `window_wait` once no generator or busy item remains, the job status says it waits for the computer, and `GET /v1/videos/generations/{id}` reports the phases `waiting for running jobs` and `waiting for the computer`.

### Added

- `media.edit` adds `{ op: "upscale", factor?: 2 }` for clips, reusing the installed image-tools Real-ESRGAN model and its existing memory admission. It sharpens each frame, downsamples the 4x result to 2x with Lanczos, preserves frame rate and duration, and copies audio. Inputs are limited to 6 MP per frame, 60 seconds and 20 minutes of estimated work (about 1.2 seconds per frame).
- `media.edit` takes a `gain` op and overlay fades (VIDEO-STUDIO-06, additive): `{ op: "gain", db (-60 to 24) }` changes the working clip's own sound level and copies the picture (a clip with no sound fails with a plain `bad_input` sentence); `audio_overlay` takes `fade_in_s` (0), `fade_out_s` (0) and `end_s` (optional, seconds on the clip's timeline) so one lane fades in and out and ends at a time without touching the clip's sound. Refusals are plain sentences: `end_s` not after `start_s`, `end_s` past the clip, fades longer than the overlay. Measured with real ffmpeg: -6.02 dB halves the level within 0.5 dB, fades ramp over the start and end windows, `end_s` cuts the overlay.
- `media.edit` takes a `crossfade` op (additive): `{ op: "crossfade", duration_s (0.3 to 1.0, default 0.5), with? }` joins like `concat` but blends each seam with `xfade` (picture) and `acrossfade` (sound), 2 to 6 clips, re-encoded to the first clip's size and rate, silence for a clip without sound; each clip must be longer than twice the blend. Refusals are plain `bad_input` sentences.

- Extend and retake a Max clip (LTX25-EDIT-01): `POST /v1/videos/generations` with `model` `ltx25-max` takes `source_video` (a path inside a declared media folder) with `extend_seconds` (1 to 6) or `retake_from_seconds` (1 to 9), on the dgrauet 0.18.0 `ExtendDistilledPipeline` and `RetakePipeline`. Sources not on the size table or not at 24 fps are re-made by the Stack's ffmpeg; refusals are plain 422 codes (`bad_source`, `bad_source_audio`, `bad_retake`, `bad_edit`, `edit_unsupported`, `source_not_found`). `qualities.ltx25max` reports `extend`, `retake`, an `edit` object and measured `extend` and `retake` footprints. Verified for real on a 10 s 1024x576 Max clip: an extend by 4 s (14 s clip, 156 s, 48.8 GB, new line transcribed correctly, no seam, source part 40.1 dB) and a retake from 5 s (new line transcribed correctly, kept part 40.0 dB, 56.5 GB).

- LTX-2.5 (Standard, Boost and Max) starts a clip from a picture and can end on a second one (VIDEO-INPUTS-01): `image` is no longer refused with `reference_unsupported` on `ltx25-q8` and `ltx25-max`, and `POST /v1/videos/generations` takes an additive `end_image` (needs `image`; Quick and Detailed refuse it). The Stack's ffmpeg fits each picture to the true clip size (fill and centre crop, no stretch); the worker passes frame 0 as a replace and the end picture as a guide on the last frame. `qualities.ltx25` and `qualities.ltx25max` report `image_to_video: true` and a new `end_image: true`; styles stay `lora_unsupported`.

- The Max profile of the LTX-2.5 video engine (LTX25-MAX-01): 1024x576, 10 s, with sound and speech, as `model` `ltx25-max` and `qualities.ltx25max` on `GET /stack/v1/video`. It runs on a second pinned runtime (`ltx25-max-gen`, dgrauet/ltx-2-mlx 0.18.0) with the ungated bf16 distilled pack (`ltx-2-5-bf16-distilled-mlx-max`, 71 GB, sha256 of every file pinned) and always passes the pack's Gemma folder to the runtime, because without it the prompt is silently ignored. Admission is the measured 48.6 GB footprint plus 5 percent, under the 64 GB per-clip cap. Standard and Boost are unchanged.

- `media.edit` on the media job lane (EDITOR-11): one job takes `inputs[]`, `ops[]` and an output and runs trim, concat, mute, frame, audio_overlay (with ducking and loudness) and fade in order with the bundled ffmpeg, within the same idle lane, path guards and deadline table as the other media kinds; at most 12 steps, 24 files and 10 minutes.

- Video, picture and music workers leave memory after a setting you can change (`stack.engines.video.keep_warm_minutes` default 2, `music` 5, `image` 10; ENGINE-IDLE-01). The 40 GB video models used to stay ten minutes after the last clip. A second clip inside the window reuses the loaded worker.

- GET /stack/v1/memory/daily reports each day's chat restarts by cause, engine stops, isolation pauses, watchdog actions, chat window shrinks, survivors stopped and sweeps from the Stack log (RESOURCE-FIX-08a).

- GET /stack/v1/hardware/budget also reports the peak memory of each tier of each category for this computer, so Home no longer keeps its own copy of the table (RESOURCE-FIX-04a).

- A regression test and a hand-run bench prove each job kind gives back its processes, ledger entry, temp files and memory (RESOURCE-FIX-10e).

- Coding runs on the vendor Splash 1.4.1 release (the same archive chat uses); the Ornith fork build `1.3.2-ornith.1` is retired. A real run on the Studio served the pinned Ornith-122B model and answered a tool call.
- Parakeet TDT 0.6B v2 int8 as the speech-to-text model on the 64 GB and 128 GB tiers (STT-PARAKEET-01 and -03): about half to a third of the word errors of Moonshine tiny, at about 1.8 GB resident. The 16 GB and 32 GB tiers keep Moonshine tiny, now bound explicitly.
- Fast Look (LOOK-01 step 3a): `POST /v1/images/looks` runs pinned YOLOX-nano in memory, returns household object tracks and scene tags, and keeps no image or labels on disk or in logs. Detailed Look remains unavailable.
- `media.companion_clip` now estimates each frame's actual key background from its border and removes muted or drifting green and magenta backgrounds with hue keying and colour unmixing (CMEDIA-KEY-01).
- `media.companion_clip` on the media job lane: removes green or magenta key backgrounds (or accepts alpha video), fits a loop or one-shot, and writes a transparent still plus compact H.264 and optional AV1 companion clips with the premultiplied-colour and matte player contract (CMEDIA-STACK-01).
- An optional chat model, Qwen3.6-35B-A3B (Unsloth UD-Q4_K_XL and its F16 picture file, pinned at one revision), that no tier installs. Home pulls it and loads it with `POST /stack/v1/models` and `.../actions`; the chosen chat model is stored in the new setting `stack.engines.chat.model` so it survives a restart, and an id that is no longer installed falls back to the tier's model (MODEL-SWITCH-01).
- Voices made from a reference clip on the Chatterbox Turbo engine (VOICES-02). `POST /v1/audio/speech` takes an optional `temperature` (0.1 to 2.0) and `pitch_semitones` (-12 to 12) beside `voice_url`; `voice_url` may be the address of a clip (WAV, MP3 or FLAC, 6 to 30 seconds) on the household's own network. The engine caches the prepared clip per sha256, passes the temperature to the model for that job only and restores its default voice after, and shifts the output pitch with the formants kept (numpy and scipy, no new dependency); a voice without a pitch skips the shift. A value out of range is refused with a plain message before the engine hears it. The clip tokenizer (S3TokenizerV2, 495 MB, pinned by commit and sha256) is fetched once, on the first clip voice.

### Fixed

- The search sidecar and the Splash chat server are in the owned-process registry, so the memory report no longer counts them as unregistered (RESOURCE-FIX-10f).

- The governor's poll bodies run one at a time, so two loops can no longer settle the same queue head or evict on a stale free-memory figure within one tick (RESOURCE-FIX-07c).

- A reserved engine load no longer waits behind a waiting picture, video or song and is never refused for a full queue; the eviction order is a table of exact ids instead of substring matches (RESOURCE-FIX-07b).

- An unload in flight no longer removes a newer admission of the same engine, the admission give-up timer is cleared, a governor refusal no longer counts toward the self-heal breaker, a job waiting for memory is no longer reported as running, and the dead generator abort branch is removed (RESOURCE-FIX-07a).

- The memory watchdog needs two samples for chat paged-out, keeps voice and the judge five minutes after a conversation, restarts chat at CRITICAL only when the Stack holds most of the memory, never awaits an unload, never evicts chat as 'the judge', and starts chat again after its restart; reserved roles are admitted under WARN (RESOURCE-FIX-06).

- The memory watchdog stops a helper process the Stack itself started when it outlives its finished job, and reports memory its ledger cannot account for, every tick; nothing is ever matched by name (RESOURCE-FIX-10c).
- Temporary files, old results, abandoned partial downloads and voice-clone clips are swept every 10 minutes and when the temp folder passes 2 GB, not only at start (RESOURCE-FIX-10b).
- A finished picture, video, music or stems job leaves no child process behind, and an idle worker's memory stays on the ledger until it exits (RESOURCE-FIX-10a).
- The video context shrink of chat runs only after the reclaim ladder and in a quiet window, restores at the next quiet moment, warms chat after both, and is counted on the memory report (RESOURCE-FIX-03).
- Every engine stop, unload and restart logs its cause; `unspecified` is gone (RESOURCE-FIX-02, Home issue 262).
- The governor's runaway watch no longer restarts chat or another reserved role for using more memory than its post-load reading; it raises a health item instead (Home issue 262: 87 chat restarts on 2026-10-29).
- Engine builds staged by URL accept the Catalog engine-index tag format, including Splash `1.3.2` and llama-server `b10797`; malformed tags are rejected before a download. The schema reuses the Catalog's one tag validator. Added a Stack-side Splash coding-wire contract for JSON and streaming shapes, model-name rewriting and the 20-second pause limit (CODE-STACK-01 S5a).

### Changed


- Pictures and video no longer refuse an adult for whom a picture came from or whom a style names (MODELS-CENSOR-05, owner ruling 2026-11-02). The signed likeness proofs, the `/stack/v1/likeness` routes, `consent_proof`, `reference_proof` and the real-person and public-figure word lists that refused a LoRA are removed; a style naming a real person is classed adult-only. A minor in a sexual context is still refused (`lora_refused`), and the child and teen lanes are unchanged.

- Coding runs on Splash, about four times faster, on an Apple silicon Mac with an M3 chip or newer, 64 GB of memory or more and macOS 26.4 or later; every other computer, and any Mac where Splash does not start, keeps llama-server. Splash is installed from the pinned release (`POST /stack/v1/engines/splash/install`), its draft model (3.8 GB) installs and is removed with the coding model, the Stack lays Splash's model cache out itself by hardlink so Splash downloads nothing and runs offline, and the whole Splash process tree pauses for chat, stops cleanly and leaves nothing behind. New settings `stack.engines.coding.engine` (auto, splash or llama-server) and `stack.engines.coding.splash_cache_gb` (8); `GET /stack/v1/roles` says which engine serves coding and why (`coding.engine`, `engine_requested`, `engine_reason`); a Splash that fails to start falls back to llama-server for the same request with a repair item. The update check now accepts version tags such as `1.3.2` in the Catalog's engine index (it accepted build numbers only, which would have rejected the whole index once Splash was in it) (CODE-STACK-01 S5a).

- The coding engine now honours thinking turned off: a request with Anthropic `thinking: {type: "disabled"}`, `chat_template_kwargs.enable_thinking: false`, `reasoning_effort: "none"` or Responses `reasoning.effort: "none"` reaches the model with thinking really off (the engine ignored the Anthropic field). It also pauses while chat is being answered (for at most 120 s at a time; `stack.engines.coding.yield_to_chat`, default on), reports the model by its pin id in replies, shows its context window and slots on `GET /stack/v1/roles`, sizes its start with the engine's dry run for any model file name, and says in plain words that `previous_response_id` is not kept (CODE-STACK-01 S3b).


- The chat engine `auto` is now llama-server on every tier (ENGINE-MLX-02), even where oMLX is installed. oMLX stays available: set `stack.engines.chat.engine` to `omlx`, and only then are its environment and the 19 GB MLX model fetched. On our benches oMLX got the tool name right 58 of 70 times against 65 of 70, made fewer tool calls on math and conversions, and leaked raw tool markup once in 60 replies. The first-run plan and the default disk totals on p64 and p128 no longer include the MLX weights (`required_free_bytes` 88.9 GB to 63.2 GB), and the disk plan lists "Faster chat engine (oMLX)" as an optional row. A Mac that already runs oMLX under `auto` returns to llama-server after the next restart; set the engine to `omlx` to keep it.


### Security

- The Python environments the Stack builds for Pocket TTS and ComfyUI
  moved to torch 2.13.0 and setuptools 84.0.0 (the Dependabot alerts
  on torch up to 2.12.1 and setuptools below 83.0.0), recompiled with
  hashes on 2026-09-20. torch 2.13 ships wheels for macOS 14 and later
  only, so those two engines now need macOS 14 or later on an Apple
  silicon Mac; the build refuses an older Mac with the reason.

### Added

- Chat and voice win over heavy jobs (ISOLATION-01): while a chat, transcription or speech request is in flight, plus a 4 s tail, the running picture, video, music or image-tools worker is paused (SIGSTOP) and then continued (SIGCONT), so a clip no longer slows a reply. The job deadline and the estimate leave the paused time out, the job card says "Paused while chat is working", and `GET /stack/v1/memory` carries an `isolation` counter block. See `docs/integrations.md`.


### Changed


- LoRA base detection reads Civitai-style files (kohya `lora_unet_layers_N` names for Z-Image, a header that declares its base) and names Pony, Illustrious, NoobAI, FLUX.1 and Chroma files in the refusal. FLUX.2 Klein 4B stays the default picture model on every tier; Z-Image-Turbo is optional and selected by name or by a LoRA made for it.

### Fixed

- The oMLX chat engine no longer returns tool names with a namespace or control token on them (`math.math`, `generate_image.generate_image`, `convert<|message|>`): the 4-bit Muse weights echo the namespace the chat template documents, and Home looked the dotted name up as an unknown tool. The Stack now rewrites a returned name that is not an offered tool, but whose halves name one, to that tool, streamed or not (ENGINE-MLX-02).

### Added

- Self-heal (ROBUST-01): an engine that exits on its own is restarted by the Stack (2 s, 10 s, 30 s, 2 min; 5 failures in 30 minutes stops it and leaves the Repairs item with the last 20 log lines), after an identity check and a one-token request, never during an install, an update, a graphics job or low memory. The crash item names the cause in plain words (out of memory, killed by the system, missing file, port in use, bad config). `GET /stack/v1/engines/self-heal` reports crashes per day and restart events; setting `stack.runtime.self_heal`. <!-- prose-lint: allow -->
- The media service (MEDIA-STACK-01): `media.probe`, `media.fetch`, `media.transcode`, `media.preview` and `media.setup`
  jobs on one idle-priority queue, quiet mode per site after four push-back failures, Home's folder declaration, and
  pinned ffmpeg, ffprobe (jellyfin-ffmpeg 8.1.3-1) and yt-dlp 2026.8.19. Home's media apps read and convert their files
  through it.

- Video clips are made messaging-ready: the stored mp4 carries a silent AAC track and a title (picture copied untouched), and
  `GET /v1/videos/generations/{job}/messages.mp4` and the stateless `POST /v1/videos/messages` prepare any clip for a text message (H.264
  yuv420p, 1280 pixel edge, 20 MB cap). Uses the ffmpeg bundled with the video environment (VIDEOSHARE-01).

- Disk plan (2026-10-17): `GET /stack/v1/install-plan` carries `disk`, what every install costs on disk per component and tier (Home itself, chat, projector, quick helper, memory search, speech to text, both voices, picture editing tools, FLUX.2 Klein, Z-Image Turbo, video, the search helper and the Python engine environments): download, installed and peak temporary bytes, marked required, recommended or optional, with the free space a plan asks for (installed size plus 20 percent plus temporary space). Sizes come from the pins' byte counts and `lib/diskPlanMeasured.json` (`bun run measure:disk-plan`); `tests/diskPlan.test.ts` fails when a pin's bytes change without it. `docs/disk-plan.json` is the same table for every tier, for clients that run before a Stack exists.
- `GET /stack/v1/components`, `POST /stack/v1/components/{id}/install` and `DELETE /stack/v1/components/{id}`: every installable part (chat models, voices, the wake word, picture and video models, picture tools, household LoRAs) as one list with size, state, tier requirement and last use, installed as a job and removed with the space freed reported; Z-Image-Turbo is an optional component on the largest computers (COMPONENTS-01).

- Memory watchdog (2026-10-17): samples the whole computer every 5 s (`GET /stack/v1/memory`), admits picture, video, image-tool and voice-engine starts only while available memory after the job's peak stays above a reserve (`stack.memory.reserve_gb`, default the larger of 8 GB and 8 percent), and walks a WARN and CRITICAL ladder with hysteresis: refuse new work, unload idle workers, cancel queued jobs, then cancel the running job (video first), evict the judge, and restart chat only after 60 s of critical. Names the biggest memory users, logs any non-Stack process above 40 GB, stops an orphaned engine of this Stack's own engines folder (parent launchd, older than 90 s, no client connected). Shutdown answers 503 `stack_restarting` with `Retry-After` instead of dropping requests. Settings `stack.memory.watchdog`, `stack.memory.reserve_gb`, `stack.memory.reap_orphans`.
- Likeness proofs (LIKENESS-01): a clip, picture or saved style that looks like a household adult is accepted only with a short-lived Ed25519 proof Home signed
  for that one thing (the picture's hash, or the style), checked on arrival and again when the job starts. New `household_photo` source for video and picture
  references, `likeness_subject` on both LoRA libraries, `PUT /stack/v1/likeness/trust`. A starting picture or edit now has to say where it came from.

- Chat on oMLX (ENGINE-MLX-01): on Apple silicon at p64 and p128 (macOS 15 or later) chat now runs on oMLX 0.7.0 with the MLX build of Muse Glimmer 30B:
  23 percent faster generation (32.5 against 26.1 tokens/s), 36 to 42 percent faster prompt processing, 2 GB less memory, level on tool calls and reasoning
  (Home's `docs/design/chat-engine-comparison-2026-10-17.md`). `stack.engines.chat.engine` is `auto` by default (`omlx`, `llama-server` and `mlx-serve` still
  name an engine); the environment (hashed requirements) and the pinned MLX model (11 files, sha256 each) are fetched in the background at start and chat moves
  over once both are verified; llama-server stays installed and takes over if oMLX fails to start twice (`chat.engine-fallback`). Rollback: set the engine to
  `llama-server`. The prompt cache lives on disk under the engine's state folder and is emptied at every launch.
- Picture generation (IMGGEN-STACK-01 and 02, IMGGEN-EDIT-01, IMGGEN-LORA-01): FLUX.2 Klein 4B and Z-Image-Turbo on mflux in an on-demand worker, `POST /v1/images/generations` with LoRAs, image to image, n up to 4, progress, cancel and a result store, the `edit` and `edit_masked` operations on `/v1/images/edits`, the LoRA library with install by Hugging Face link, `GET /stack/v1/image`, `POST /stack/v1/image/install`.

- Video generation (VIDEO-GEN-01 to 03): `POST /v1/videos/generations` makes a 5 s, 832 x 480, 24 fps clip (text to video, or picture to video) with
  Wan2.2 TI2V-5B FastWan on mlx-video, in about 132 s on an M5 Max with a 44.1 GB peak, on tier p128 only (p64 cannot hold the 44.1 GB clip beside chat). A job API with progress by phase,
  cancel, 202 past the deadline, and the clip (H.264 mp4 and a JPEG poster) fetched by URL; one on-demand worker that exits after ten idle minutes;
  pinned weights, tokenizer and mlx-video source; a household LoRA library (`/stack/v1/video/loras`) with hash, licence and all-ages or adult-only
  class; a reference picture must be one this Stack generated. `GET /stack/v1/video` reports state, limits and what to install.
- Image tools (IMAGETOOLS-01): `POST /v1/images/edits` removes a background (Apple's on-device foreground finder on a Mac, IS-Net ONNX elsewhere),
  erases an object under a mask (Big-LaMa), upscales 2x or 4x (Real-ESRGAN general x4v3) and resizes, on a picture the person already has. One
  on-demand worker in a managed Python environment (onnxruntime, no torch) that exits when idle; three pinned ONNX models (389 MB) in the install
  plan; `GET /stack/v1/image-tools` reports state, models and limits. Output is a fresh PNG with no metadata.
- The Stack builds, starts and restarts the DuckDuckGo web search service Home's search uses (STACK-DDGS-01): a managed Python 3.12
  environment (pinned `ddgs==9.16.0`, hashed requirements) and a loopback sidecar, supervised with a growing pause between restarts.
  `GET /stack/v1/search` returns its address and state; a failed build or a service that keeps stopping is a `search.ddgs` health
  item with a Try again fix. A failing sidecar never fails the Stack.
- Chatterbox Turbo on MLX as a second voice engine beside Pocket TTS (VOICE-STUDIO-01): laughs, coughs, sighs and other tags in
  speech; `stack.voice.engine` picks the engine (the default is Chatterbox Turbo on computers with 64 GB or more, Pocket TTS below),
  and a voice engine that will not start falls back to Pocket TTS with a health warning. The role and each voice carry `tts.tags`.

- `GET /stack/v1/install-plan` returns the pinned models to install for this computer's tier, ready to post to the pull route, starter chat model first, with sizes, what is already installed and whether they fit the disk. Sizing now follows one rule: system plus graphics memory on unified-memory computers, graphics memory only otherwise, and an unreadable graphics memory is unknown (the optional `vram_gb` query supplies it) instead of a guess.
- `POST /v1/tokenize` gives the chat engine's own token count for a
  list of messages (rendered with the engine's chat template) or a raw
  string, so Home sizes its chat window with real counts (2026-10-06).
- The voice engine runs offline always; the Stack fetches a voice a
  request names, or the voice-cloning weights when voice cloning is
  turned on with a token, once and verified, before the engine uses
  it, and refuses a voice it cannot pin or cloning it cannot serve
  with the reason (2026-09-20). New setting
  `stack.engines.tts.voice_cloning`.
- A second chat engine for Apple silicon Macs, mlx-serve v26.9.4, as a
  pinned release beside llama-server; `stack.engines.chat.engine`
  chooses which one serves the chat wire after a restart, and an MLX
  model installs as a directory of files, each checksummed
  (2026-09-20).

### Changed


- On macOS the governor counts memory the system can reclaim (the file
  cache, purgeable memory, the inactive and speculative queues) as
  available, the way Activity Monitor does, instead of free plus
  inactive pages alone, so the 8B chat starts on a 24 GB Mac with
  normal memory pressure. Kernel warn or critical pressure still holds
  every new load. A waiting load's reason now says "available" and names
  the margin the machine keeps back. (STACK-AVAIL-MEM-01)
- The Stack is MaiPai Home's engine foundation, not a product
  (2026-09-20, `.github/docs/DECISIONS.md`). The backend was started
  fresh on that design: the governor, the kernel memory readers, the
  model store and its on-disk layout, the resumable checksummed
  downloads, the engine catalog and install, the identity probe, the
  health list, the role declaration, the profiles, the engine swap and
  rollback, and the launchd service were kept with their tests; the
  supervisor is now per role (spawned, managed, or a read-only url
  binding) with the same lifecycle; the event feed is one typed
  server-sent stream that stays open and replays by sequence; every
  setting is declared once and served for Home's renderer; readiness,
  updates against the Catalog's signed index, the job queue shape, the
  privacy rows, the precious-state declaration and the diagnostics
  bundle are routes Home calls. Loopback is the only authentication.
- The shared helpers (log, withTimeout, paths, archive, the zip writer,
  the hardware probe, the openapi router) come from `@maipai/core` in
  `getmaipai/shared` (pinned `core-v0.1.0`); the local copies are gone.
- The state database has three tables (`meta`, `models`, `health`) and
  one migration. A data directory from before the refocus does not
  migrate (nothing was ever installed): the daemon refuses it with a
  message naming the path.

### Removed

- The console, the showroom, the library, the palette, the helper, the
  MCP server, the Tauri desktop app, the installer and docs site, the
  operator login, client keys, the alert channels, detection and
  adoption of other tools, model groups, the series and live samplers,
  the weekly digest, storage hygiene and accounting, the network probe,
  the licence sentences, the setup plan, the speed test, the
  maintenance scheduler (Home owns every schedule and calls the Stack's
  routes), the Stack-release update manifests, the user docs tier, the
  release workflows, and every test and script for them. The product
  era's history is in git at `d4e088e`.
