---
type: reference
audience: developer
---

# MaiPai Stack: the contract with Home

This is the central document for anything that talks to the Stack. Home
is the only caller; Bot calls it by running Home's platform code on the
robot. The API itself is self-documenting (Hono routes as Zod schemas,
the generated `docs/api/openapi.json`, the explorer at `/api/docs`);
this file is the design of the seams and the shapes Home builds
against.

Every change to a seam is additive (org compatibility rule): a
field or endpoint Home relies on is never removed or repurposed without
a versioned path and a changelog note. The wire shapes named below are
pinned in `@maipai/spec` (tag `spec-v0.1.2` in `getmaipai/commons`),
which the backend imports straight from the package; the only
Stack-local wire shape is the voice, declared in `backend/src/wire/voice.ts`
because `spec-v0.1.0` never carried it. The shapes: the role request
and reply headers, the event feed envelope, the health item, the
settings declaration, the precious-state declaration, the speech
session's `SttWireEvent` and `SttTranscribeResponse`, and the job.
The org rule "shared record changes go through the spec first" applies
to them.

## Authentication: loopback plus Home's token (ISOLATION-04)

The daemon binds `127.0.0.1` on its declared port (default 8770) and
nothing else. There is no LAN setting, no session, no operator. Loopback
alone is not private from a web page, though: a page in a browser on the
same computer can send requests to 127.0.0.1 (CSRF), and a page whose name
is re-pointed at 127.0.0.1 (DNS rebinding) reads the answers. So three
checks run in front of every route (`backend/src/lib/requestGuard.ts`):

1. **Host.** The name must be `127.0.0.1`, `localhost` or `[::1]`, any port
   (the SSH link to an engine computer lands on a different local port).
   Anything else is 421 `host_not_allowed`, on GET too.
2. **Origin.** Absent (a program) or equal to Host. A page on another origin
   is 403 `origin_not_allowed`, on GET too. A CORS preflight is never
   answered with permission; it gets the bare 404.
3. **Token on every write.** A `POST`, `PUT`, `PATCH` or `DELETE` must carry
   `x-maipai-home-token`, the same credential the full view uses (below).
   Missing is 401 `home_token_required`, wrong is 401 `home_token_refused`,
   and a `text/plain` or form-encoded body is 415 `content_type_not_allowed`
   (the bodies a page can send without a preflight). Reads (`GET`, health)
   stay open on loopback after checks 1 and 2.

**Gated downloads (GATED-DL-01).** A model host that answers 401 or 403 means the file is gated. The install job then ends `failed` with
`status: "needs_token"` and `result: { code: "needs_token", model, host, message }`, where `message` is the sentence to show ("This model is
gated on Hugging Face. Paste a Hugging Face access token to download it."). `GET /stack/v1/downloads/gated` lists the installs waiting and
whether a token is saved; `POST /stack/v1/downloads/token` with `{ "token": "..." }` writes `stack.updates.hf_token` (encrypted, sent only to
the model host) and starts the waiting installs again, so nobody re-picks the model. Home's token or an admin session only; an app key
cannot reach it. The token is never returned, logged or put in an error. The kit's `StackModelsPage` shows the dialog (`StackNeedsToken`)
when the client has `downloadToken`.

**App keys (APP-KEYS-01).** A program that is not Home can use the OpenAI-shaped routes (and, with the `browser` scope, the hosted browser's
agent routes) with a key an admin makes on the admin page (Connections, App keys) or through `POST /stack/v1/app-keys`. The key looks like
`mpk_` plus 43 characters and goes in the standard header, `Authorization: Bearer <key>`. Home's token path is unchanged: a request that carries
`x-maipai-home-token` never goes through the key path.

- **Shown once, stored hashed.** The create call returns `key` once. The Stack stores an HMAC-SHA256 of it under a pepper in
  `data/keys/app-key-pepper` (mode 600), a name, the first 8 characters, the scopes, the last-used time and a use count. A lost key is
  revoked and replaced, never shown again. The key is never logged, listed or put in a health item.
- **Scopes.** `chat` (`POST /v1/chat/completions`, `/v1/responses`; the chat and coding roles), `vision` (the same two routes for the vision role,
  and any request with a picture in it), `speech` (`POST /v1/audio/transcriptions`, `/v1/audio/speech`), `models` (`GET /v1/models`) and
  `browser` (the hosted browser's agent routes, below). Otherwise a key reaches no other route: the remaining `/stack/v1/*` routes, jobs,
  embeddings, pictures, video, music, the Anthropic wire and key management answer 403 `app_key_route_not_allowed`. A chat request that names
  another role (for example `image` or `router`) is 403 `app_key_role_not_allowed`. A missing scope is 403 `app_key_scope_missing`, and the text
  names the scope.
- **Browser scope.** A key with `browser` drives the hosted browser on `/stack/v1/browser/sessions`, loopback only: `GET /` and `POST /` (list,
  create), `GET /{id}` and `DELETE /{id}` (read, close), `POST /{id}/goto`, `POST /{id}/act`, `GET /{id}/snapshot`, `GET /{id}/extract` and
  `GET /{id}/screenshot`. An id is one path segment other than the fixed paths `profiles` and `suggest`, which are never taken for a session id.
  Everything else under `/stack/v1/browser` stays refused with 403 `app_key_route_not_allowed` even for a browser-scoped key: handoff, resume,
  approve, refuse, downloads, profiles, suggest and stream. A person decides handoff and approval, so an app key must never reach those.
- **Refusals.** An unknown or misshapen key is 401 `app_key_unknown`; a revoked one is 401 `app_key_revoked` (both with `www-authenticate: Bearer`).
  A write with no key and no Home token to a `/v1/` route is 401 `home_token_required`, and its text now says to make an app key.
  Host, Origin and form-body checks (421, 403, 415) run first, as for Home. Keys work on the loopback listener only, never on the Tailscale one.
- **No Home privileges.** A key cannot claim `x-stack-caller: live`, so its jobs queue as ordinary callers, and it can never ask for the full view of
  an adult job (that needs Home's token).
- **Rate and room.** Per key, 60 requests a minute and 2 at once; all keys together, 4 at once, so Home's interactive work always has room
  (`STACK_APP_KEY_RATE_PER_MINUTE`, `STACK_APP_KEY_MAX_CONCURRENT`, `STACK_APP_KEY_MAX_CONCURRENT_ALL`). Over a limit is 429 with `retry-after`
  and the code `app_key_rate_limited`, `app_key_busy` or `app_keys_busy`. A streamed answer holds its slot until the stream ends. Chat and
  transcription requests from a key pause heavy jobs the same way Home's do (ISOLATION-01). Home's requests never count against these limits.
- **Audit and health.** Each use is one log line `app_key.use` (key id and name, method, path; no prompt, no key). Refusals are `app_key.refused`
  (at most one a minute per key and code). Making and revoking a key are `admin.action.app_key.created` and `.revoked`, with the source (`admin` or `home`).
  A key that goes over its limit raises the warning `app-key-throttled.<id>`, and a revoked key still in use raises `app-key-revoked-in-use.<id>`.

| Route | Needs |
|---|---|
| `GET /stack/v1/app-keys` | Home's token or an admin session. Lists keys with scopes, state, last use. Never the key. |
| `POST /stack/v1/app-keys` | Same. Body `{ name, scopes }`. Returns `{ key, app_key }` once. |
| `POST /stack/v1/app-keys/{id}/revoke` | Same. Works at once. |
| `DELETE /stack/v1/app-keys/{id}` | Same. Removes a revoked key's entry. |

The token file `data/keys/home-view-token` is made when the Stack starts, so
an install from before this change gets one on its first start with no data
touched. Home reads it from that file (or `STACK_HOME_VIEW_TOKEN`, or the
copy an admin stored for an engine computer) and sends it on every call.
Anything a person or a package should reach passes through Home, which owns
identity and permissions, and Home never proxies the Stack raw.

**The engines (ISOLATION-04, ISOLATION-04b).** Every engine the Stack starts
on a loopback port gets a key of its own at every launch (`newLaunchKey()`,
never on a command line), and the Stack sends it as `Authorization: Bearer`
on everything it asks that engine:

| Engine | How the key is taken |
|---|---|
| llama-server (chat, judge, router, embed, vision, coding) | `LLAMA_API_KEY`; `/health` stays open |
| oMLX | its own launch key |
| Splash (coding, chat) | `SPLASH_API_KEY` (its `--api-key`); `/health` and `/ready` stay open |
| Speech worker (speech to text, a Bun server of ours) | `STACK_ENGINE_KEY`; `backend/src/lib/loopbackGuard.ts` |
| Voice server (Chatterbox, `mlx_tts_server.py`) | `STACK_ENGINE_KEY`; `speech/engine_guard.py`, placed beside the script at every launch |
| Pocket TTS | no key option in `pocket-tts serve`, so the Stack starts the same server through `speech/pocket_tts_server.py`, which puts `engine_guard.py` in front of every HTTP and websocket route |

A page that finds one of the random ports gets 421 for a re-pointed name
(DNS rebinding), 403 for any `Origin`, and 401 without the key (a CORS
preflight is a 403 or 501, never permission). Our own engines (speech worker,
voice server, Pocket TTS launcher) apply all three checks to GET too and
refuse every `Origin` outright, since their callers are programs; only
`GET /health` (the Stack's liveness probe) skips the key. Direct callers of
the speech worker (the transcription jobs, spatial sound, the live
dictation websocket) send `RoleSession.engineHeaders`.

**Not covered yet (follow-up ISOLATION-04c).** Each is a program we do not
build and cannot add a key to without a wrapper that could not be proven here:
- ComfyUI (the `image` role's server, `--listen 127.0.0.1`): has no key
  option. Its built-in same-origin check stops a cross-site page but not DNS
  rebinding. It is not installed on the live hub today; a wrapper that
  prepends an aiohttp middleware (as the Pocket TTS launcher does) is the
  fix, to be proven against a real install.
- mlx-serve (the older MLX chat server): its key flag, if any, is not
  checked. Not installed on the live hub today.
- The search sidecar (`ddgs_sidecar.py`): refuses a forged Host and any
  `Origin` (so a page cannot read it), but takes no key, because Home calls
  it directly at the address `GET /stack/v1/search` gives out; a key means a
  Home change. It serves public search results only.
The picture, video, music, stems, beats and align engines run as one-shot
commands that listen on no port.

## The role contract (`/v1/*`)

OpenAI-shaped, so an existing client library works unchanged.

| Path | Roles | Wire |
|---|---|---|
| `POST /v1/chat/completions` | `chat`, `coding`, `judge`, `router`, `vision` | chat completions; `stream: true` passes the engine's SSE bytes through unchanged including `[DONE]`; `tools`, `tool_choice`, `response_format` and `chat_template_kwargs` pass through |
| `POST /v1/tokenize` | `chat`, `coding`, `judge`, `router`, `vision` | the engine's own token count, `{ count }`: send `messages` (with `tools` and `chat_template_kwargs` when the turn carries them, rendered with the engine's chat template, no generation prompt, then tokenized) or a raw `content` string, exactly one; an image part counts as the template's media marker only, not the image's own tokens; an engine with no token-count route is a 501 that says so, never an estimate (oMLX has none; the Stack asks it for one token and reads its own prompt size, which is exact) |
| `POST /v1/messages` | `coding` | Anthropic Messages, served natively by the coding engine (llama-server b12589): `stream: true` is the engine's SSE bytes unchanged, with `tool_use` and `tool_result` blocks, thinking blocks, usage and stop reasons. The Stack drops client sampling, bounds `thinking.budget_tokens` by `stack.engines.coding.thinking_budget_ceiling`, and translates nothing. `model` is `coding` or the coding model's id. |
| `POST /v1/messages/count_tokens` | `coding` | Anthropic token count, the engine's own, unchanged. |
| `POST /v1/responses` | `coding` | OpenAI Responses, served natively by the coding engine (no `previous_response_id`: the engine refuses it). Same sampling and thinking rules as above. A wire the engine does not serve answers `501` with a sentence saying what to use, without starting the engine. |
| `POST /v1/classify` | `chat` | one label from a fixed set for a piece of text; see "Classify" below |
| `POST /v1/embeddings` | `embed` | embeddings |
| `POST /v1/audio/transcriptions` | `stt` | transcription (multipart audio) |
| `POST /v1/audio/speaker-embedding` | `stt` | short-clip speaker embedding |
| `POST /v1/audio/separate` | `stt` | split a short clip into two voices; 503 `not_installed` until the Voice separation part is installed |
| `POST /v1/audio/events` | `stt` | raw mono PCM16 sound-event classification, at most 4 seconds; send `?sampleRate=8000..48000`, content type `audio/pcm;format=s16le;channels=1`; returns closed-list `{ events: [{ class, score }] }`; audio and results are not stored |
| `POST /v1/audio/mouth-timings` | `stt` | one sentence of WAV speech in, recognizer word timings out |
| `POST /v1/audio/transcriptions/jobs` | `stt` | long-file transcription job (JSON/base64 audio or video, up to 3 hours) |
| `POST /v1/audio/speech` | `tts` | speech; phrase-level streaming and cancel |
| `POST /v1/images/generations` | `image` | the job API with a wait; on a Mac with the picture models installed the mflux worker answers (see Picture generation below), otherwise the supervised ComfyUI |
| `POST /v1/videos/generations` | `video` | the job API with a wait; progress by phase, cancel, the clip fetched by URL (see Video generation below) |
| `POST /v1/audio/music` | `music` | the job API with a wait; progress by stage, cancel, the song fetched by URL (see Music generation below) |
| `POST /v1/audio/stems` | `music` | the job API with a wait; splits a song made here into vocals, drums, bass and other; each result can seed later music edits |
| `POST /v1/audio/sound` | `music` | the job API with a wait; a sound effect or ambience from a sentence (Stable Audio 3 Small-SFX), 1 to 47 s, its silent tail cut and its loudness set; see Sound effects below |
| `POST /v1/audio/score` | `music` | audio to MIDI plus a JSON note list (Spotify Basic Pitch); see Score transcription below |
| `POST /v1/audio/voice-convert` | `music` | the job API with a wait; converts a vocal toward a reference voice |
| `POST /v1/audio/align` | `music` | the job API with a wait; known lyrics plus a song in, one `{ t, end, text }` per word out (MMS forced aligner); see "Lyric timing" below |
| `GET /v1/models` | all | role ids plus installed model ids in OpenAI's list shape; `?role=coding` lists only the coding role's served model with `context_length` and `thinking_budget_ceiling` (an empty list when none is installed; never starts the engine) |

**Classify (`POST /v1/classify`).** Send `{ "set": "mail_worth", "text": "..." }`
(1 to 20000 characters) and get `{ "label": "alert" }` back, where the label is
one of the set's labels (`alert`, `digest`, `silent` for `mail_worth`). The chat
role sorts the message into exactly one label: a strict JSON schema constrains
the answer, sampling sits at temperature 0 with thinking off, and the message is
passed to the engine as data, never instructions. An unknown set or empty text
is a 400 before the engine is touched. A bad or unknown model answer, or an
engine status that is not 200, is a 502 with code `bad_label`; no ready chat
engine is the usual 503 with `offline_reason`; anything else is a 502 with code
`classify_failed`. No error carries a `label`, so the caller treats any error as
`digest` and keeps going.

The request's common fields are spec `RoleRequest`: `model` carries a
role id (`"chat"`) or an installed model id. An installed model id on a
chat request selects that model's own process for the request; when the
field is a role id, the currently active process is used. Generator
roles accept `quality: fast | everyday | best`; `stream` and
`timeout_ms` are optional; everything else passes to the engine
unchanged.

**Every reply** carries the identity headers, spec `RoleReplyHeaders`:

| Header | Value |
|---|---|
| `x-maipai-engine` | the engine host and build that answered (`local b12589-6f5c9ad21`, or `local omlx-0.7.0` when chat runs on oMLX), or `none` |
| `x-maipai-model` | the model file that answered (`Qwen3-8B-Q4_K_M.gguf`), or `none` |
| `x-maipai-revision` | the model's pinned revision (`7c41481f…`) when the process knows its model record, the engine build otherwise, or `none` |

**Failure shapes**, never a 404 for a known role:

| Status | Body | When |
|---|---|---|
| 503 | `{ error, role, state, offline_reason }` | the role has no ready engine; `state` is the role state and `offline_reason` the supervisor's reason |
| 409 | `{ error, model, reason: "unverified", missing: [...] }` | a named model whose provenance is incomplete |
| 400 | `{ error, roles: [...] }` | an unknown role or model id, with the declared ids |
| 499 | `{ error: "Request cancelled" }` | Home cancelled the request |
| 504 | `{ error }` | the engine timed out on a request while still healthy |

Home's `engineIdentity` check reads the headers instead of probing a
process. Home's own `/v1` is never a raw pass-through: the Stack's
`/v1/chat/completions` answers as the model (no memory, no guards, no
person); Home's answers as the household's assistant through the turn
engine. A client that wants the model is Home's business to authorize.

## Three calls, worked

```bash
curl -s http://127.0.0.1:8770/stack/v1/roles | jq '.roles[] | {id, state}'
```

The `state` values are `notInstalled`, `installed`, `loaded`, `ready`, and `offline`, describing how available each role is.

```bash
curl -si http://127.0.0.1:8770/v1/chat/completions -H 'content-type: application/json' -d '{"model":"chat","messages":[{"role":"user","content":"Say OK."}]}'
```

The three identity headers come back on every reply, and a 503 carries `offline_reason` when the role is not ready.

```bash
curl -s http://127.0.0.1:8770/stack/v1/health | jq '.items[] | {code, severity, fix}'
```

Each item has one fix action that Home renders as a button.

## Classification (`POST /v1/classify`, CLASSIFY-ROUTE-01)

Ask the chat role for one label of a fixed set, for background triage of mail the person sent.

```bash
curl -s http://127.0.0.1:8770/v1/classify -H 'content-type: application/json' -d '{"set":"mail_worth","text":"Pickup moved to Thursday."}'
```

The body is `{ "set": "mail_worth", "text": string }` (1 to 20000 chars); anything else in the body is refused with 400. The reply is `{ "label": "alert" | "digest" | "silent" }` with the three identity headers, from the engine that answered. Errors never carry a `label`: an unknown set or empty text is 400; a bad or unknown model answer or an engine error status is 502 `bad_label`; no ready chat engine is 503 with `offline_reason`; anything else is 502 `classify_failed`. The caller treats any error as `digest`, so a failed classification still lands in the daily summary instead of being lost.

## The control API (`/stack/v1/*`)

| Surface | Path | What Home does with it |
|---|---|---|
| Roles | `GET /stack/v1/roles` | the Engines page: per role, its declaration, `enabled` and `priority` (ADMIN-04, below); the derived state (`notInstalled`, `installed`, `loaded` with the reason it is not ready, `ready` with `checkedAt`, `offline` with `reason`) and `since`; the bound model with its measured or estimated footprint; `check` (what the last readiness run said: `not checked`, `passed`, `failed` with the reason, `skipped`; `stale` once a model, engine or setting changed after the run); `identity` (whether the process reports the expected model file or build); on the `chat` and `vision` rows, `reads_pictures` (true when the running process was launched with a projector, or, with nothing running, the selected model's projector is installed; a URL binding never claims it); on the `coding` row, `coding: { state, keep_warm_minutes, idle_seconds, slots, slots_busy, cannot_fit_reason }` (CODE-STACK-01 S2; `state` is `notInstalled`, `installed` = on disk and unloaded, `loading`, `ready`, `busy` or `offline`; reading it never starts the engine, and `cannot_fit_reason` is also the row's `reason` while `installed`) |
| Engines | `GET /stack/v1/engines`; `POST /stack/v1/engines/{name}/install` (no body: this machine's pin; `{ tag, url, sha256, size }`: stage a build beside the current one without activating it); `POST /stack/v1/engines/{name}/{start,stop,restart}`; `PUT /stack/v1/engines/{name}/current` (drain, relink, post-load check, relink back and start again on failure; a build that nothing running uses only moves its link); `DELETE /stack/v1/engines/{name}/builds/{tag}` (never the current one) | pinned builds and their install and version state (`current` / `notCurrent` with the reason, `needsRestart`), and `update: { newest, since } | null` (a newer upstream release than the installed build and the ISO date the Stack first noticed that tag; read from public release data at most every 12 hours while `stack.updates.enabled` is on, never downloaded); the actions behind Home's buttons |
| Models | `GET /stack/v1/models`; `GET /stack/v1/models/catalog` (the pins this build ships); `POST /stack/v1/models` (pull by pin); `GET /stack/v1/models/{id}/file` (installed wakeword assets only, bytes rechecked against the pin); `POST /stack/v1/models/import`; `DELETE /stack/v1/models/{id}`; `POST /stack/v1/models/{id}/actions` (`load`, `unload`, `pin`, `unpin`) | the model list with provenance, install state, runtime state and measured footprint; install from the Catalog index or import a verified local file; give Home a verified wakeword asset to serve to its paired robots |
| Jobs | `POST /stack/v1/jobs`; `GET /stack/v1/jobs/{id}`; `DELETE /stack/v1/jobs/{id}`; result by id | Home's picture, video and music packages |
| Media segments | Submit `media.segments` through `/stack/v1/jobs`; `GET /stack/v1/segments/{sha256}`; `GET /stack/v1/segments/{sha256}/skip`; `GET /stack/v1/segments/{sha256}/source`; `POST /stack/v1/segments/{sha256}/render`; `PUT /stack/v1/segments/{sha256}/segments/{id}`; `DELETE /stack/v1/segments/{sha256}` | File-hash keyed segment analysis over a stored audio copy, STT transcript, local chat detection, optional clean-reference alignment, digital-silence bumper slots and learned stinger fingerprints scoped to an opaque optional `showKey`, skip ranges, human corrections and rendered cut copies. Adjacent detected ads share a bumper group's identifier. URL fetches use the Stack's own User-Agent by default and are capped at 250 MB. `GET /stack/v1/segments/{sha256}/source` streams the stored copy (the exact bytes the record was made for; `Range` requests answer 206, 416 past the end, `ETag` is the hash) so Home can adopt the same copy; 404 when there is no record or the file was removed from the store. |
| Media watches (STACK-WATCH-01) | `POST /stack/v1/watches`; `GET /stack/v1/watches`; `GET /stack/v1/watches/status?feedUrl=`; `GET`, `PATCH` and `DELETE /stack/v1/watches/{id}`; `POST /stack/v1/watches/{id}/check`; `POST /stack/v1/watches/{id}/episodes/retry` | Anonymous podcast feed watches: the Stack owns the schedule and the downloads, Home owns who follows and who skips. See "Media watches" below. |
| Health | `GET /stack/v1/health`; `POST /stack/v1/health/{code}/{fix,resolve,ignore,snooze}` | Home's Repairs list: the problem list as data, the fix button calls `fix` and shows the result. Severity `info` is good to know (never a problem); every other severity needs attention. A fix with action `open_screen` carries `screen` (a `screens.json` id) and is opened, not called. `snoozable` items hide for a day through `snooze`. `health.changed` carries `needs` and `info` counts. Sources register in one place: `docs/plans/needs-attention-2026-11-30.md` |
| Readiness | `POST /stack/v1/check`; `GET /stack/v1/check/latest` | the check Home schedules and the "Check now" button; the latest run carries `stale` and `staleReason` once a model, engine or setting changed after it ran |
| Updates | `GET /stack/v1/updates`; `POST /stack/v1/updates/check`; `POST /stack/v1/updates/engines/{name}/{apply,rollback}` | the Updates page: installed, available, last checked, notes, go back |
| Stack self-update (SELF-UPDATE-01) | `GET /stack/v1/self-update`; `POST /stack/v1/self-update/check` (`{force?}`); `POST /stack/v1/self-update/apply` (`{tag}`, 202); `POST /stack/v1/self-update/rollback` (202) | the Stack's own release: `installed`, `available` (+ `available_since`), `last_checked`, `previous` (the go-back target), `managed` (false for a Stack Home placed or one run from source, which cannot update itself), and `run` (`idle`, `running`, `updated`, `rolled_back`, `failed` with the installer's reason). Apply runs `<prefix>/install.sh update --tag <tag>` in a process that outlives the Stack: checksum verified, `current` swapped, `previous` kept, restart, `/healthz` checked, automatic go-back; `data/` untouched. Only the tag the last check found is accepted |
| Events | `GET /stack/v1/events` (SSE) | Home's notification bridge, below |
| Hardware and budget | `GET /stack/v1/hardware`; `GET /stack/v1/hardware/budget`; `GET /stack/v1/hardware/budget/decisions` | the facts behind "what your computer can run", the memory picture (with the active `tier`, the in-force `margin_bytes` and `reading_degraded`), the governor's last 200 decisions. `role_slots` lists each llama-server role's selected `slots`, `context_per_slot`, memory at that count, marginal bytes per extra slot, `slots_source`, `slots_reason` and `admission`; zero per-role and global settings mean auto, where negligible marginal cost (below `slot_negligible_percent`) permits growth up to `auto_slots_max` and the governor's admission limit. |
| Engine self-heal | `GET /stack/v1/engines/self-heal` | an engine that exits on its own is restarted by the Stack (2 s, 10 s, 30 s, 2 min, stop after 5 failures in 30 minutes); the response has `enabled`, `crashesByDay` (UTC day, `crashes`, `healed`, `gaveUp`, 14 days), `events` (last 50: `crashed`, `healed` with `seconds`, `gave_up`; each `id` is stable per incident so a caller notifies once), `POST /stack/v1/engines/self-heal/restart` ({role, reason}; answers {accepted, why}) lets a health check ask for one restart that counts toward the breaker (event `requested_by_canary`, log `engine.restart_requested_by_canary`); `blocker` (why a restart, canary or prewarm must wait right now, or null), `stopped` (roles whose retries ended; the Repairs item `engine.crashed.<role>` carries the fix and the last 20 log lines) and `healing`; setting `stack.runtime.self_heal` |
| Graphics compiler health | `GET /stack/v1/engines/gpu-health` | compiles one tiny shader through the compiler service the engines use (GPU-HEALTH-01); `{ ok, reason }`, `reason` the household sentence when the Mac's compiler does not answer, null otherwise; a Mac that cannot be asked reads ok |
| Memory watchdog | `GET /stack/v1/memory` | the whole computer's memory every 5 s (available, free, wired, compressed, swap and its 30 s growth, the kernel's pressure level), the watchdog's `level` (`normal`, `warn`, `critical`), `reserve_bytes`, `generation_paused`, the Stack's own processes, the biggest users by name (`stack: true` marks the Stack's), `recent_actions`. Settings: `stack.memory.watchdog` (on), `stack.memory.budget_percent` (the reserve includes the share outside the Stack budget), `stack.memory.reap_orphans` (on), `stack.memory.shrink_for_waiting_jobs` (on: a generator job that cannot fit puts warm idle models away, then moves chat and voice to Reduced and pauses judge, tts, stt and embed, and only last turns chat off; each step waits for running requests, and every step is undone in reverse order when the job ends; off keeps the old rules; see `docs/dev.md` SHRINK-LADDER-01). While the level is not `normal`, `POST /v1/images/generations` and `/v1/videos/generations` answer 503 `no_memory` with the numbers; a video job the watchdog stopped (queued or running) ends `cancelled` with status `paused: low memory` and code `memory_cancelled` (a Max job ends `failed` with the same code), distinct from a person's Stop (`cancelled`), a worker crash (`worker_stopped`) and a refusal at submit (`no_memory`); picture and music jobs still report `no_memory` for the same stop. A job that waited 3 minutes for memory ends `failed` with status `no_memory`. The running job is the last thing the watchdog gives up. At CRITICAL, one step per round (5 s ticks): unload idle workers and the idle voice engine, evict the idle judge, then, when nobody has used chat, speech or voice for 2 minutes and the newest raw reading is still critical, put chat on the smaller Reduced model through the same swap as `POST /stack/v1/tiers/reduced`; wait 10 s after anything that freed memory, re-read the pressure, and only if the raw reading (without the ladder's hysteresis) is still critical cancel the running job (video first). A person who is chatting keeps the full model: the Reduced step is skipped and the job is the one that yields (the worker is also stopped while a turn runs, see below). If a chat turn starts while the swap is attempted, the swap answers `waiting` and the step is tried once more, then skipped. Reduced that the watchdog entered is left again when the level has been `normal` for a minute and no turn is running (Reduced is one state with three holders, Home through `POST /stack/v1/tiers/reduced`, the Max window and the watchdog; a leave or the 30 minute lease cap drops only its own holder, and chat returns to the full model when none is left). Log lines `memory.action` with actions `unload-idle`, `evict-judge`, `reduce-chat`, `cancel-running`, `restore-chat`. Memory held by other programs is named and never touched; the Stack still gives back its own idle memory first. Health items `memory-low` and `memory-critical`; a `pressure` event with `source: memory-watchdog` on critical (at most one per 10 minutes). During shutdown every route except `/healthz` answers 503 `stack_restarting` with `Retry-After: 5`. |

Admission leases: `POST /stack/v1/memory/admission-leases` accepts `{id, role?, bytes?, tier?, wait?, profile?}`. A coding tool sends `profile: "coding"` and `tier: "standard"|"boost"|"max"`, and no bytes: standard holds nothing; boost holds this computer's coding working room; max holds all the memory that can be spared, unloads idle models and makes new work wait. Boost and Max picture, video and music jobs wait while either is held. Chat and voice are never reduced or paused. `profile: "coding-max"` still works and means the max tier. `POST /stack/v1/memory/admission-leases/{id}/renew` renews and polls `{renewed, admitted, position, bytes}`; an unrenewed lease ends after 15 minutes. `profile_leases` in `GET /stack/v1/memory` reports profile, tier, bytes, admission state and expiry without release ids.
| Resource history | `GET /stack/v1/resources/history?range=1h\|24h\|7d\|30d`; `GET /stack/v1/resources/summary` | the admin page's Resources charts and Overview cards: memory, swap, CPU, Stack bytes by process, queue depth over time (5 s samples for 24 h, then 1 minute for 7 days, then 1 hour for 30 days, at most 600 points); GPU and tokens per second are `null` until a cheap source exists. Each point also carries `roles` (bytes by engine role, the role's process and its children). `GET /stack/v1/resources/engines`: one row per engine process (memory now, 24 h peak and mean, uptime, restarts, last use, residency and keep-warm facts). `GET /stack/v1/resources/events?range=`: timeline markers (loaded, unloaded, restart, mode switch, problem) kept 30 days from the event feed. Read only |
| Admin sign-in | `POST /stack/v1/admin/setup` (first run, one-time code from the log or `<data>/admin-setup-code`, local only); `POST /stack/v1/admin/login`; `POST /stack/v1/admin/logout`; `POST /stack/v1/admin/password`; `GET /stack/v1/admin/session` | the Stack's own admin page, never Home. One admin, argon2id password, `stack_admin` cookie (HttpOnly, SameSite=Strict; 12 h, 30 min idle). A signed-in cookie is accepted on `/stack/v1/*` beside Home's token; a write with a cookie also needs `x-stack-admin: 1` and a same-host Origin. 5 wrong passwords per 15 minutes per address then 429. Reset: `maipai-stack admin reset` on the computer. With `stack.admin.tailscale` on, the same page is also served on the computer's Tailscale address, where every request needs a session and setup is refused |
| Admin actions | `POST /stack/v1/service/restart` (202, then the unit restarts the Stack about a second later; 409 `service_not_installed` when no launchd or systemd unit exists); `POST /stack/v1/engines/{name}/restart` (404 for an unknown engine); `POST /stack/v1/host/reboot` (403 `reboot_disabled` unless setting `stack.admin.allow_reboot` is on, default off; 202 then the operating system restarts); `GET /stack/v1/logs?tail=` (1 to 2000 lines, default 200, newest last) | same guard as every `/stack/v1/*` route: Home's token, or an admin session with `x-stack-admin: 1` and a same-host Origin. Each call is logged as `admin.action.<name>` with time, `source` (`admin` or `home`) and remote address. The log lines are redacted (tokens, keys, cookies, passwords, session ids, setup codes become `[redacted]`) before they leave the Stack |
| Install plan | `GET /stack/v1/install-plan[?vram_gb=N]` | the first-run wizard: `level`, `tier`, the `memory_gb` and `memory_source` (`unified`, `graphics`, `override`, `unknown`) they were judged on, and `models`, the pinned files for the tier's roles, starter first (`starter: true`, a small chat model so chats start while the large one downloads), each shaped as a `POST /stack/v1/models` body plus `starter` and `installed`; `total_bytes`, `remaining_bytes` (not yet installed), `free_disk_bytes`, `fits_disk`. Memory is system plus graphics memory on unified-memory computers, graphics memory only (CUDA VRAM summed) otherwise; if that cannot be read, `level` is null and `memory_source` `unknown` until Home passes the person's total VRAM as `vram_gb` (integer, 1 to 512) | the install step: post each model to the pull route |
| Profile recommend | `POST /stack/v1/profiles/recommend` body `{}` (optional `vram_gb`, and `roles: [{role, enabled?, priority?}]` that overrides the stored switches for this question only) | the admin page and Home's setup wizard (ADMIN-05): `memory`, `matched` (a shipped tier within 25 percent above its floor, p16 up to 24 GB, else null), `custom_recommended` (`plan` with `tier`, `chat_model`, `budget` and per-role `state`, `model`, `peak_bytes`, `basis` measured or estimated, `slot`, `fit` fits, queues or refused, `reason`; and `why[]` in plain words), `templates[]`, `saved` (the last applied mode) and `replan` (`needed` when a saved matched or recommended choice was made on other memory). Writes nothing | the three-way choice; never choose a tier yourself |
| Profile apply | `POST /stack/v1/profiles/apply` `{mode: matched \| custom_recommended \| custom, tier?, plan?: {roles: [{role, enabled?, priority?}]}}` | writes the ADMIN-04 role settings (and `stack.engines.chat.model` when the plan names another chat model), audited as `admin.action.profile.apply`, saves the mode, and starts the pinned installs the tier needs as ordinary install jobs. 200 `{mode, tier, plan, settings, installs[], skipped[]}`; 400 for Custom without roles or a bad value; 409 when memory clears no tier or `tier` is above this computer. A role the computer cannot run is left as it was | the Features screen and the wizard's apply step |
| Settings | `GET /stack/v1/settings` (the declaration with values); `PUT /stack/v1/settings`; `POST /stack/v1/settings/apply` | Home's generic settings renderer, below |
| Storage | `POST /stack/v1/storage/sweep` | the prune Home schedules (orphaned blobs past their grace period), then tidy; the response includes removed bytes and counts per sweep |
| Storage usage | `GET /stack/v1/storage/usage[?refresh=1]` | per drive (this computer first, then each added drive): total, free and used bytes, and the used space split into models (with a per-feature list), styles, engines, Stack data and everything else on the drive; plus totals across drives with the model share. Sizes are measured by walking the folders (hard links counted once), cached five minutes; an unplugged drive is listed with `connected: false` and no sizes |
| Declared folders | `PUT /stack/v1/storage/declared-folders` | a program next to the Stack (Home) sends `{ owner, label, folders: [{ id, label, path, kind: "data" \| "backups" }] }`; the call replaces what that owner sent before, and an empty list removes it. The Stack measures those folders in the background (never during a request) and the usage route adds one `app_data` and one `app_backups` part to the drive each folder sits on (found by device), beside models, engines and Stack data. A part's `bytes` is `null`, never zero, while it is still `status: "measuring"` or when the Stack's user cannot read it (`status: "not_readable"`); `partial` means some subfolders were unreadable, so the size is a lower bound (the admin page shows the number plainly, rounded down, never up, with "partial: some subfolders could not be read" in the slice tooltip; the slice is always labelled "<owner label> data" or "<owner label> backups", the folders' own labels stay in `items`). `?quick=1` returns the cached numbers at once. 422 for a path that is not absolute. The Stack knows no Home folder names: Home must declare them, and a standalone Stack simply has none |
| Privacy | `GET /stack/v1/privacy` | the outbound endpoint rows for Home's privacy page, below |
| Backup | `GET /stack/v1/backup` | the precious-state declaration for Home's backup, below |
| Diagnostics | `GET /stack/v1/diagnostics` | a redacted zip (log tail, health, hardware without the computer name, settings, versions) Home hands to the person; nothing is sent anywhere |
| Voices | `GET /stack/v1/voices` | every voice the `tts` engine in effect can render with its declared metadata (id, name, description, language, country, gender, source (`preset`, `starter` for the `starter-voices` pack once a voice passed its listening gate, `community`, `cloned`), `onDisk`, licence, revision) plus `engine` and the capability flag `tts: { engine, tags }`, `tags` being the bracketed tags the engine renders as sounds (`[laugh]`, `[cough]`, ...; empty for Pocket TTS). `GET /stack/v1/roles` gives the `tts` role the same flag as `tts: { engine, requested, tags, fallback_reason }`. The engine is chosen by `stack.voice.engine` (`auto` is the tier's default); `voice_url` is ignored by the MLX engine, which has one built-in voice; Home's voice picker reads it |
| Liveness | `GET /healthz` | `{ ok, version, contract, uptimeSeconds }`; Home checks its pinned minimum Stack version and the `contract` number here at boot. `contract` is one integer, starting at 1, bumped only when a route or field is removed or repurposed; additive changes never bump it, so a Home on another computer refuses a Stack whose number it does not know |

Home calls every maintenance action; the Stack keeps no schedule of its
own. Every route is Zod-typed and the generated `docs/api/openapi.json`
is the reference; a row above whose path is not yet in that document is
not built, and BACKLOG.md carries its item.

## Fit solver: what runs where (FIT-SOLVER-03, 2026-11-30)

Plan: [docs/plans/fit-solver-2026-11-30.md](plans/fit-solver-2026-11-30.md). The Stack reads each graphics card on its own
(bus kind from the kernel's `removable` mark on Linux, so an external card is volatile) plus system memory, builds a model
ladder per ticked feature from the tier rows and the catalog's measured sizes, and solves twice: with the external cards
(`full`) and without them (`guaranteed`).

- `POST /stack/v1/fit-solver/preview` with `{ features?, pins? }` changes nothing. Omit `features` for the default suite
  (critical features that fit the internal card, never pictures). The answer holds `guaranteed` and `full`, each with
  `placements`, `unavailable`, `shortfalls`, per-device `devices[{ id, name, kind, usable_bytes, reserve_bytes, free_bytes,
  segments[] }]` and `totals`, plus `reasons` in plain sentences.
- `POST /stack/v1/fit-solver/apply` takes the same body, refuses (409) a plan whose guaranteed solve does not fit, stores the
  plan (meta key `fit.applied`) and writes the standard-level pick of each ticked feature that has a model list when this
  computer has a hardware profile. `sizeMachine` and the tier rows stay as the fallback.
- **Run on** (plan: [run-on-pin-2026-12-01.md](plans/run-on-pin-2026-12-01.md)). Each feature may be pinned to a kind of device:
  `auto` (default), `internal`, `external`, `cpu`, or `device:<id>` for one card (preview only for now; not stored). The choice is the setting
  `stack.roles.<role>.run_on`, and `.run_on_ack` records that the person accepted an external pin on a critical feature (it
  stops when the card is unplugged). `PUT /stack/v1/roles/{role}/run-on` with `{ run_on, acknowledge_unplug_risk? }` stores it
  and answers with the preview; a critical feature pinned `external` without the acknowledgement is refused (409). Preview and
  apply accept `run_on` (feature id to choice, what-if) and `acknowledge_unplug_risk` (feature ids); apply stores them. The
  answer's `run_on[]` lists, per feature, `value`, `options` (what this computer offers, with plain labels), `unmet`
  (`got_device_id`, `reason`: set when the choice could not be kept) and `acknowledged`; each placement carries `run_on`.
  The solver treats a pin as a fixed constraint. If it does not fit, the feature falls back to Automatic and `unmet` says so;
  if the device is missing (the external card is unplugged) the feature is unavailable until it returns, never moved
  silently, and the pin is kept. An unmet choice raises the health item `fit.run-on-unmet.<feature>` and one
  `fit.run_on_unmet` event (`feature`, `requested`, `got`, `reason`) per change.
- Events on the feed: `fit.applied`; `fit.devices_changed` (`added`, `removed`, `guaranteed_ok`); `fit.role_moved` (`feature`,
  `role`, `from`, `to` as `{ device_id, model }` or null, and a plain `reason`).
- Hot-plug: the daemon checks the cards every 5 seconds. When the list changes and a plan was applied, it re-plans, pins each
  moved role to its card (`CUDA_VISIBLE_DEVICES` set to the card's driver identity, empty for the processor) and recycles it
  between requests. Critical features sit on internal devices, so an unplug never restarts them.

## Network routes

The Stack can store HTTP proxy routes and rules, test a route and resolve the route for a request. See the [network routes developer guide](dev/egress.md) for the current API and implementation limits.

## Service wall

Every request to YouTube, its sign-in and token hosts and the three skip services passes one limiter (`backend/src/egress/serviceWall/`), at the egress door and at the relay that child programs use. The numbers come from the `service-wall` spec record.

- A block (429, captcha, bot check, sign-in wall, a 403 on an unexpired address, three failures in a row) stops that service on that route. It is not probed or retried and ends by the clock.
- Caps are household wide over 24 hours. Background work runs one request at a time and runs out first. Pictures and video have their own caps and are only fetched for what a person opened.
- `background` defaults to true; only a person's request passes false.
- `yt-dlp` always goes through the relay, with no retries for a covered address. Code sandboxes and agent browser sessions cannot reach covered hosts.
- Limit: inside an encrypted tunnel the relay counts one per connection, not one per request, and reads no reply. Blocks there come from the program's error text.
- An unreadable state file stops everything covered for the block; an unwritable one refuses the request.

## YouTube upload feed (YT-FEED-01)

`POST /stack/v1/youtube/feed` takes `{ channel, background?, egress? }` with Home's token and answers `{ channel_id, channel_title, items: [{ id, title, published }] }`, newest first as the public feed lists them (about 15). `published` is an ISO time or null. Text is decoded once.

`channel` is a `/channel/UC...`, `/user/NAME` or `/playlist?list=...` address, or a bare channel or playlist id. It costs one request to YouTube, through the limiter. Send `background: true` for a scheduled check, so it takes the background slot and cap; left out, it counts as a person's request.

A `/@handle` or `/c/NAME` address is 404 `no_feed` and sends nothing, because finding its feed needs a second request: the caller reads it another way and keeps the `/channel/` address after that. A feed YouTube does not have is 422 `gone`. A failed or unreadable reply is 503 `transient`, and a limiter refusal keeps its own code (`service_stopped`, `service_cap`).

## YouTube linked account lists and changes (YT-SYNC-01, Stack half)

All paths below are under `/stack/v1/youtube` and use the linked account's access token from the TV device-code grant. `POST /account/list` takes `{ access_token, list: "subscriptions" | "watch_later" | "liked" | "playlists" | "playlist", playlist_id?, continuation?, background?, egress? }` and returns `{ items: [{ kind: "channel" | "video" | "playlist", id, title, channel_id?, channel_title?, duration_seconds?, set_video_id? }], continuation, complete }`. `complete` is true only for a recognized, fully parsed page with no continuation. An unrecognized or partial response is an error. `POST /account/push` takes `{ access_token, action: "subscribe" | "unsubscribe" | "like" | "unlike" | "watch_later_add" | "watch_later_remove", id, background?, egress? }` and returns `{ ok: true }` only after YouTube confirms the change. Token refusals return 401 `{ error, code: "expired" }`; YouTube requests use the TVHTML5 InnerTube client through the YouTube service wall, with the caller's `background` flag. The Stack does not store or log the access token.

## YouTube relay (YT-RELAY-01)

All paths below are under `/stack/v1/youtube`. `POST` needs Home's token; the `GET` routes are open on loopback and the unguessable session id is what grants them. Session and track ids are opaque. No reply includes an upstream host or signed address.

`POST /sessions` JSON request: `{ video: string, audience: "adult" | "child", egress?: string }`. `video` is an 11 character id. A 201 reply is `{ session, expires_at, duration?, live: false, tracks }`. Each track has `{ id, kind: "video" | "audio" | "muxed", mime, codecs, width?, height?, fps?, bitrate?, bytes, language?, default? }`. A live item is 422 `{ error, code: "live" }`. Reader errors are 422 with codes `age`, `geo`, `gone`, `live`, `refused`, `sign_in`, or 503 with code `transient`; other failures return 503 with their code. Resolve uses one player request. The expiry is the earliest positive upstream `expire` plus one hour, capped at six hours; if no positive expiry is present, it is six hours. At most 64 sessions are retained.

`GET /sessions/{session}/tracks/{track}` accepts one `Range` header in `bytes=a-b`, `bytes=a-`, or `bytes=-n` form. No range returns 200 and the full body. A satisfiable range returns 206 with `Content-Range: bytes start-end/length`, `Content-Length`, `Accept-Ranges: bytes`, and the track MIME type. The end is clamped to the final byte. An invalid or unsatisfiable range returns 416 with `Content-Range: bytes */length`; a missing or expired session or track returns 404 `{ error, code: "not_found" }`. Upstream reads are bounded and resume from the next unread byte after a dropped or stalled body.

`GET /sessions/{session}/hls.m3u8` returns 200 and an HLS master playlist, or 404 `{ error, code: "not_found" | "no_hls" }`. `GET /sessions/{session}/hls/{track}.m3u8` returns 200 and a media playlist, or 404 with `not_found` or `no_hls`. Media playlist segment URIs are relative `../tracks/{track}` byte-range requests. When Home gives a playback device a short-lived signed address, Home must rewrite every relative playlist URI through that device address. Home owns age gates and must enforce them before creating a session and before sharing a signed address. Signed addresses must be short lived and scoped to the device.


### Storyboards and replay heat (YT-STORYBOARD-01)

`POST /storyboard` takes `{ video, audience, egress? }` with the same Home-token write authentication as `/sessions`. It returns `{ id, duration?, levels, heat }`; each level has `width`, `height`, `count`, `columns`, `rows`, `interval_ms` and `sheets`. `id` is a random 32-byte opaque capability, expires after 30 minutes and is one of at most 64 retained IDs. `sheets` is the ceiling of count divided by the tile capacity. `heat` contains replay ranges `{ start_s, end_s, value }`; unavailable heat data is an empty list, while a block or limiter refusal is returned to the caller. `GET /storyboard/{id}/{level}/{sheet}` returns one image sheet, fetched on demand and cached under the Stack data directory by video, level and sheet (8 MiB per sheet, 256 MiB total by default, least-recently-used eviction). Image addresses are restricted to HTTPS YouTube, ytimg and googlevideo hosts.

### Captions, transcripts and HLS subtitles (YT-TRANSCRIPT-01)

`POST /sessions/{session}/transcript` takes `{ language?: BCP-47 }` and returns `{ language, source: "captions" | "auto_captions" | "translation" | "speech", translated_from?, cues }`. `language` always names the actual cue text. Caption selection prefers exact language, then the same primary language, with uploaded tracks before automatic tracks. With no requested language it chooses an uploaded track first, or the automatic original. When the requested language is unavailable, Stack translation is attempted; failed translation serves the original track under its own language. If there are no caption tracks, speech recognition reads the smallest mp4a audio track from the session (up to 250 MB and 3 hours); an unreported language is `und`, and translation can then apply. Caption text must be WEBVTT. Concurrent identical requests are coalesced and transcript results live only as long as the session. The master HLS playlist lists each transcript language once even when requested-language and source-language keys refer to the same transcript; either URL key serves the matching subtitle playlist and segment.

`GET /sessions/{session}/subtitles/{language}.m3u8` and `.vtt` expose only a transcript already created on that session. The VOD playlist has one relative VTT segment. The master playlist lists generated transcript languages in the `subs` group.

Gaps: there is no signature-cipher or SABR reader, no PO token, no yt-dlp caption fallback, no I-frame playlist in HLS, the preroll shape is unverified, and the reader has not been tested against the real service. Tests and fixtures use local-only addresses.

## YouTube HEVC rendition (YT-HEVC-01)

`POST /stack/v1/youtube/sessions/{session}/hevc` takes `{ caller, height: 1440 | 2160 }` and answers 201 with `{ id, playlist, duration, height }`. The playlist is a fixed VOD timeline with a 4 second fMP4 segment cadence; read it and its `init.mp4`/numbered segments from the returned Stack path. `DELETE /stack/v1/youtube/hevc/{id}` stops the transcode and removes its files. `404 no_hevc` means the relay has no video above 1080p at or below the requested height, has no finite duration, or this computer lacks its platform hardware HEVC encoder. `404 not_found` means the relay or rendition expired. `429 busy` means two renditions are reserved or this caller already has one. Other tool startup errors are 503 and include the repair action. Capacity is two total, one per opaque caller; an idle rendition is dropped after 90 seconds. The source is read only from this Stack's loopback relay tracks. Gaps: transcoding requires VideoToolbox on macOS or NVENC on Linux; no software fallback or HDR tone mapping is provided.

## YouTube live recording (YT-LIVE-01)

`POST /stack/v1/youtube/recordings` takes `{ video, audience: "adult" | "child", max_height: 360..2160, caller, egress? }` and answers 202 `{ recording }`. `GET /stack/v1/youtube/recordings/{id}` returns `{ id, state, caller, bytes, seconds, error? }`; `POST /stack/v1/youtube/recordings/{id}/stop` requests a graceful stop; `GET /stack/v1/youtube/recordings/{id}/file` serves a finished MP4 and supports one byte range. Every POST needs Home's token. Home checks owner or admin before stop; the Stack only stores the opaque caller. A 400 explains invalid input, 404 `not_found` means the id is unavailable, and 429 `busy` means both recording slots are active. A stop sends SIGINT and escalates to SIGKILL after 30 seconds. Recordings under 15 seconds are discarded. Requests use the pinned yt-dlp and ffmpeg on the media lane through the service-wall relay and resolved egress route. Gaps: recordings are in-memory state and are lost at Stack restart; callers must poll state for completion.

## The search service (STACK-DDGS-01)

`GET /stack/v1/search` returns `{ ddgs: { state, url, phase, reason, restarts, library } }`. The Stack builds a managed Python 3.12
environment (pinned `ddgs==9.16.0`, hashed requirements, the same uv builder as the voice engines) when it starts, runs the loopback
sidecar (`backend/src/search/ddgs_sidecar.py`) and restarts it when it dies. `state` is `building`, `starting`, `ready`, `failed`,
`unsupported` (no requirements file for this platform) or `disabled`; `url` is set only while `ready`, and Home searches that
address itself (the Stack carries no searches and logs no words). A failed build or a service that keeps stopping is the health item
`search.ddgs` whose fix `retry_download` restarts the attempt; `POST /stack/v1/search/retry` does the same. Adults-only gates stay in Home.
When the library's `auto` mode returns nothing, the sidecar asks each engine `auto` already uses one at a time, then `auto` in a second region, and a query of more than 8 words that still finds nothing is retried once with its first 6 non-stop words in the same order (no model, no added words; the answer then carries `shortened: true`). `429 {"error":"blocked"}` means every try was blocked or challenged; engines that answered with nothing give `200 {"rows":[]}`. The sidecar logs counts of nothing and never the words (SIDECAR-EMPTY-01). A query is sent up to ten times across engines, one at a time (`auto`, the eight engines, `auto` in a second region), and a shortened retry adds up to ten more, so twenty at most; the shortened query is a subset of the original words. A result whose address is not an absolute http or https address (an engine's relative redirector path) is dropped, never followed, and if that leaves nothing the next engine is tried. Ad and click-tracker redirect addresses (`AD_REDIRECT_PATTERNS`: bing.com/aclick, duckduckgo.com/y.js, googleadservices.com, doubleclick.net, googlesyndication.com, and `aclick`, `adclick` or `click?` paths) are dropped the same way, and a repeated address (trailing slash and host case ignored) keeps only its first row. One form of a query makes at most 4 tries (`auto` plus the first three engines) with a 0.3 second pause between them, because a burst of requests gets this address blocked, and each engine is asked for twice the rows wanted so ads cannot crowd out real pages. Every answer carries `diag`, counts only (tries, blocked, empty, per engine hits, kept, dropped as not absolute, ad or duplicate, errors by class), never the words; a try that crashes is counted and the next engine is tried, and a 502 names its class (`timeout`, `network`, `engine` or `other`).

## Operating system updates (OS-UPDATES-01)

`GET /stack/v1/os-updates` reports `supported` (with a plain `reason` when not), the `provider`, `pending` updates (`name`, `from`, `to`, `security`),
`security_count`, `reboot_required` and its reasons, `can_apply` and `apply_blocked` (why not), `reboot_allowed` and the last `run`. It is a local
read: Linux runs `apt-get -s upgrade` and reads `/var/run/reboot-required`; macOS has no local read, so its list stays empty until `POST /check`
(`softwareupdate -l`, which asks Apple). `POST /check` on Linux asks the root helper to run `apt-get update`. `POST /apply` needs the setting
`stack.osupdates.apply` (403 without) and the root helper `maipai-osctl` (`refresh` and `upgrade` only, no arguments, no reboot; installed with
`hwctl/install-osctl.sh`), answers 202 and runs in the background. Applying is never offered on macOS. The Stack never restarts the computer by itself;
the existing `POST /stack/v1/admin/host/reboot` (needs `stack.admin.allow_reboot`) is the person's separate choice. `GET /history` keeps the last 20 runs.
Plan: [plans/os-updates-2026-11-30.md](plans/os-updates-2026-11-30.md).

## Hardware care (HW-CARE-01)

`GET /stack/v1/care` returns what this computer is (`machine`: laptop, desktop, server or Mac, and whether a graphics card sits behind
Thunderbolt), its `devices`, `sensors` (temperature, fan speed, power, load, state; each with `warn_at` and `critical_at` where the
hardware gives them), `controls` and current `alerts`. Readings are at most 10 seconds old. `GET /care/history?sensor=&minutes=` gives one
sensor's last hour (kept in memory only). A control is a choice or a bounded number with an `automatic` value. `PUT /care/controls/{id}`
`{value}` holds it until the lease ends (`stack.care.lease_minutes`, 15 by default); `DELETE` gives it back at once. A change needs the
setting `stack.care.management` (off by default; 403 without it) and the root helper `maipai-hwctl` (built in `scripts/maipai-hwctl.sh`,
installed with `hwctl/install-hwctl.sh` from the release; without it controls say why they are read only). A value outside the control's
bounds is 400. Every hold ends when its lease ends, when the Stack stops, at the next start after a crash, and when any sensor reaches
its critical limit. Providers (`backend/src/care/providers/`): `machine`, `nvidia`, `hwmon`, `msi-ec`, `razer-pad`. Adding a provider
means one file that returns devices, sensors and controls; the routes and the Hardware screen do not change. Not built: the eGPU smart
plug (it needs a network address and login the Stack does not hold). Plan: [plans/hardware-care-2026-11-30.md](plans/hardware-care-2026-11-30.md).

**Pause and stop a download.** A model download is a job of kind `model.install` and appears in `GET /stack/v1/jobs` with `bytesPerSecond`
and per-file `items`. `POST /stack/v1/jobs/{id}/pause` stops the transfer and keeps the part already on disk (`state` `paused`, no `job.done`);
`POST /stack/v1/jobs/{id}/resume` runs the same job again and the download continues from the partial file with an HTTP range request.
`DELETE /stack/v1/jobs/{id}` stops a running or paused download and removes the unfinished file. Both new routes answer 409 for a job that
cannot be paused (engine and part downloads can only be stopped) or is in the wrong state. The kit's `StackDownloads` panel and
`StackDownloadsChip` (`commons/ui`) draw these; a host gives its `StackClient` a `downloads` adapter.

**What Home does with downloads (contract for Home).** Home keeps no download list, record or forwarder, and has no downloads screen of its
own: the spec screen `downloads` (`spec/stack/screens.json`, kit page `StackDownloadsPage`, tab Models) is the one menu entry Home draws, and
Home mounts the same kit page over its `StackClient` (`downloads` adapter: `GET /stack/v1/jobs`, narrowed with `downloadsFromJobs`, then the
pause, resume and `DELETE` routes above). The one thing Home adds is a notification. On the event feed Home reads `job.done` and acts only when
`kind` is `model.install`, `engine.install`, `engine.stage`, `component.install`, `part.update` or `image.install`: `ok: true` is "download
finished", `ok: false` is "download failed" (a `cancelled` job also arrives as `ok: false` with `reason` "Cancelled by Home."; Home does not
notify for it). `job.done` carries no file name, so Home reads `GET /stack/v1/jobs/{job}` once and uses `items[0].label` (or `input.model`,
`input.engine`) as the name and `reason` as the Stack's own sentence for a failure (a gated model has `status` `needs_token` and its sentence in
`reason`; Home shows that and lets the person open the Downloads screen). It does not rewrite the Stack's wording. `job.progress` is for
the open screen only; Home does not turn it into notifications. Pause and Stop are admin-only in Home: that is a per-person access rule Home
adds around the mounted page (the kit page takes `readOnly`, a sentence; with it the rows show and Pause and Stop are not drawn), never a Stack feature. The Stack stays anonymous and applies no rule of its own
beyond the admin session or Home's token.

The Stack's own release notice: with update checks on (the default) the Stack looks at `getmaipai/stack` releases at most every 12 hours and, the
first time it sees a newer one with a build for this computer, emits `stack.update_available` (`{installed, available}`) on the event feed. The
check only notifies; `POST /stack/v1/self-update/apply` is the only thing that installs and it needs the person's click. Home shows its own
notice from that event or from `GET /stack/v1/self-update` (`available`, `available_since`).

## The event feed

`GET /stack/v1/events` is a server-sent stream that stays open. Each
event is `id: <seq>`, `event: <id>` and `data: <envelope>`, where the
envelope (spec `StackEvent`) is `{ id, at, seq, data }` and `data`'s
shape per id is fixed by the schema. A reconnect with `Last-Event-Id`
replays from the in-memory ring (500 events), then continues live. The
ids and what `data` carries:

| Event | `data` | Home maps it to |
|---|---|---|
| `role.state` | `{ role, state, since, reason? }` | the Engines page live state |
| `engine.state` | `{ engine, state, reason? }` | the Engines page; an `offline` becomes a Repairs entry |
| `pressure` | `{ pressure, free_memory_bytes, floor_bytes, available_percent }`, or `{ pressure, reason, id }` when the governor acted on one process | a quiet admin status |
| `job.progress` | `{ job, kind, state, percent, completed_bytes, total_bytes, status, bytesPerSecond?, items? }` | the package's progress; also model and engine downloads (optional per-file state uses `completedBytes` and `totalBytes`) |
| `job.done` | `{ job, kind, ok, reason? }` | the package's result |
| `model.installed` | `{ model, path }` or `{ model, removed: true }` | an admin notification |
| `update.available` | `{ kind: "engine" or "model", name, installed, available }` | an admin notification with the Updates link |
| `update.applied` | `{ kind, name, tag }` | an admin notification |
| `update.failed` | `{ kind, name?, reason }` | an immediate admin notification plus the `failed-swap` health item (`failed-swap.<name>` for an engine other than llama-server) |
| `health.changed` | `{ code, severity, title, open }` | a Repairs entry opened or closed |
| `watch.episode` | `{ watchId, feedUrl, guid, state, percent, fileSha256, reason }` | the episode's progress on a watched show (see "Media watches"); not in the pinned spec's id list, read it by id |
| `watch.checked` | `{ watchId, feedUrl, newEpisodes }` | a feed check finished; `newEpisodes` is how many new episodes were queued for analysis |
| `browser.needs_person` | `{ session, host, reason, key_name, needed }` | one open/close transition for a browser hand-off; `key_name` is the app key name or null for Home, never a person |

The Stack notifies its own admin (plan: `docs/plans/stack-notifications-2026-12-01.md`; Owner-approved: 2026-12-01 (Jesse in chat)); Home's notification
system (org `NOTIFICATIONS.md`) remains the only thing that notifies people, and Home is still a subscriber of this feed. Progress events are live only and never become history.

## Adult jobs: the redacted view and the full view (ADULT-LOCK-04)

A job made with `audience: "adult"` (picture generate and edit, video, or a generic job whose `input.audience` is `adult`) is reported
to every caller as state and progress only. This is the Stack's half of Home's Adult lock; the job's `classification` second lock
(`lora_not_allowed` and the audience checks) is unchanged.

**What the standard view of an adult job holds.** `GET /stack/v1/jobs`, `GET` and `DELETE /stack/v1/jobs/{id}`: `id`, `kind`, `role`, `state`,
`percent`, `position`, the dates, `status` equal to the state, `input` reduced to `{ audience: "adult" }` (plus `tier` when set), `result: null`,
`reason` a fixed line on failure or cancel, no `items` and no byte counts. `GET /stack/v1/events`: a `job.progress` of an adult job carries
`job`, `kind`, `state`, `percent`, `status` (the state) and `position`; its `job.done` carries `job`, `kind`, `ok` and no `reason`.
`GET /v1/videos/generations/{job}` and `GET /v1/images/generations/{job}`: `state`, `phase`, `progress`, `phase_progress`,
`progress_fraction`, `stage`, `eta_seconds`, `position` and `code` stay; `stage_label`, `step`, `steps`, `preview_url`, `preview_step` are null,
`data` is `[]` and a failure's `error` is a fixed line. The files of an adult job (`preview.jpg`, the clip, `poster.jpg`, `messages.mp4`, a
picture and its thumbnail) answer the same 404 as a file that is gone. The request that makes the job (`POST`) is the maker's own call and
answers as before. An adult job is known by its job record, and after a restart by `audience: "adult"` in the result's `meta.json`.

**The full view.** Home asks for it per request, after it has checked the person's unlock proof, with two headers:

| Header | Value |
|---|---|
| `x-maipai-view` | `full` |
| `x-maipai-home-token` | the Stack's Home credential |

The credential is a random value the Stack keeps in `data/keys/home-view-token` (made at first use, mode 600), or `STACK_HOME_VIEW_TOKEN` (at
least 16 characters) when the unit that starts the Stack sets it; Home reads the file, or sets the variable and keeps the same value. The
Stack never returns it from any route. A request with `x-maipai-view: full` and a missing or wrong token is refused on every route, adult job
or not, with 403 `{ code: "full_view_forbidden" }` (so a caller cannot find out which jobs are adult by trying); a request without
`x-maipai-view`, or with the token alone, gets the standard view. The full view of a job that is not adult is the same as its standard view.
Logs never carry a prompt, a LoRA name or a file name of a job (typed events, counts and codes only).

## Health items

Spec `HealthItem` (`health-item.schema.json`): `{ code, severity:
critical | error | warning, title, text, since, cause, fix?: { label,
action } }`. `code` is stable and unique per condition; Home keys its
Repairs list on it. `fix.action` is one of `restart_engine`,
`free_memory`, `retry_download`, `rollback_update`, `reinstall_engine`,
`reinstall_model`; Home renders
the label and calls `POST /stack/v1/health/{code}/fix`, which returns
`{ ok, result }`. A code that needs a human (a host to plug back in)
has no `fix` and Home shows the cause.

## Status: one read (STACK-STATUS-01)

`GET /stack/v1/status` returns the spec's `StackStatus` in one composed,
read-only response. Home's status page reads this contract (HOME-STATUS-01).
Health is `ok` when no blocking issue is present, `degraded` for an error
or critical health item, critical memory pressure or a nearly full disk,
`down` only when the chat engine is stopped, and `updating` while an engine
update runs. Each problem includes its plain cause, an optional related
part and one fix label (or the standing message that the Stack is watching
and nothing can be pressed yet). The disk-full problem appears below the
5 GB margin and clears when free space returns above it.

Jobs are returned newest first, up to 50. `running` stays `running`;
`queued`, `stalled`, `paused` and `waiting_for_you` map to `waiting`;
`failed` and `cancelled` map to `failed`; and `done` stays `done`. The
response composes the health list, job list, governor and memory watchdog;
it starts no work.

## Activity: what the Stack is doing now (ACTIVITY-01)

`GET /stack/v1/activity` returns the spec's `StackActivity` (commons `spec-v0.1.527`) in one read, so Stack admin and Home draw the same
Activity screen from one answer. It joins the job table, the memory governor, the engine rows, the health list and hardware care, and starts no work.

- `running`: jobs that have begun working, with `percent`, `elapsed_s` (since the job really began, not since it was submitted) and `eta_s`.
  `eta_s` is bytes left over speed for a download, else the elapsed time scaled by progress once a job is 5 percent done; it is `null` when
  the Stack cannot tell, never a guess.
- `queued`: jobs waiting, in line order, each with a plain `waiting_reason` (memory is low, N jobs ahead, its turn). A generator the governor has not
  admitted yet counts here too, with the memory reason.
- `recent`: the last 20 finished, failed or stopped jobs, newest first, each with an `outcome` sentence and no controls.
- `engines`: processes holding memory, with the job each one serves. `computer`: memory and the hottest temperature (null without sensors).
  `needs_attention`: the count the Health screen shows. `health` is the same word as `/status` (one function, `stackHealthWord`).
- The Adult lock applies: an adult job is shown through `jobView`, so it keeps kind, state, percent and place in line and loses model, prompt and result
  unless Home sends the full view headers (the same rule as `/jobs`).
- `label` is the plain job name ("Video generation"); `detail` is the finer word after it (the tier: "Standard", "Boost", "Max"), shown as
  "Video generation (Boost)". `source` (ACTIVITY-02) is the app that asked, a plain name and never a person: "MaiPai Home" for a request that
  carries Home's token, an app key's own name, "Podcast ads" for the watch and segments services. It is stamped once by the request door
  (`lib/jobSource.ts`), kept beside the job, and null when the Stack cannot tell. Home may add the part of itself that asked in the
  `x-maipai-feature` header ("Podcasts"); the Stack honours it only with Home's token and only as a plain label (letters, digits, spaces, up to 40
  characters), and then `source` reads "MaiPai Home: Podcasts". An adult job in the standard view has neither.
- Pause, resume and stop use the existing job routes (`POST /jobs/{id}/pause`, `/resume`, `DELETE /jobs/{id}`); `can_pause` and `can_cancel` say which apply.
- Screen: `StackActivityPage` in `commons/ui`, listed as `activity` in `commons/spec/stack/screens.json`. Home gets it from the menu with no screen of its own.

The chat engine setting `context_length` defaults to `0`, which selects the largest context admitted by the fit plan up to the model's trained context. A positive owner setting is used as-is; the governor still makes the final memory admission decision.

## The settings declaration

Spec `StackSetting` (`stack-setting.schema.json`): a `SettingsKey` from
`home/spec` (`key`, `scope: device`, `selector: number | select | text |
boolean`, `range`, `default`, `label`, `help`, `section: { id, order }`,
`level: basic | advanced | expert`, `secret`, `needs`, `lives_in:
stack`, `honoured_by`) plus the Stack's value half: `needs_restart`,
`in_effect`, `pending`. One shape, so Home's generic settings renderer
(org `SETTINGS.md`) draws the Stack's keys the way it draws its own.
`GET /stack/v1/settings` returns every declaration with its values;
`PUT` validates against the declaration and stores; `POST .../apply`
promotes pending values (Home restarts the service through the service
manager). Home never declares a Stack key of its own; the one Home-side
setting is the Stack's port, declared once in Home's settings definition
and filled by the installer.

**Role switches (ADMIN-04).** Every role has two declared settings in the
`roles` section ("Features"): `stack.roles.<role>.enabled` (boolean, default
on, applies at once) and `stack.roles.<role>.priority` (integer 1 to 1000,
lower is served first; every role defaults to 100, so the queue keeps arrival order until a role is ranked). A
role that is off is never started (`getProcess` refuses it) and never
admitted (the governor refuses it, with the reason); its row on
`GET /stack/v1/roles` has `enabled: false`, state `offline` with cause
`disabled`, and `reason` and `plain_reason` say it is turned off and which
setting turns it on. Turning a role off unloads a running engine (judge and
router share chat's process and leave it alone). `priority` orders the
governor's waiting queue within a class and caller rank, then arrival order.
A `PUT /stack/v1/settings` that touches a `stack.roles.*` key writes one
`admin.action.roles.update` log line with the time, source (`admin` or `home`),
remote address and the changed keys. Home and the admin page read and write
these through the same settings route.

Keys as declared today, all under `stack.`: `memory.budget_percent`, `memory.keep_free_percent`,
`memory.low_water_pct`, `memory.low_water_floor_bytes`,
`memory.sustained_polls`; `updates.enabled`, `updates.model_host`;
`runtime.idle_unload_minutes`, `runtime.idle_unload_on_battery_minutes`,
`runtime.download_cap_mbps`, `runtime.port`;
`engines.chat.engine` (`auto`, the default, `omlx`, `llama-server` or `mlx-serve`: which engine answers the chat wire after a restart; `auto` is llama-server on every tier even when oMLX is installed (ENGINE-MLX-02), `omlx` is the opt-in, and chat falls back to llama-server if oMLX fails to start twice; ENGINE-MLX-01);
`engines.llama_server.context_length`, `.slots`, `.threads`,
`.cache_ram_mb`, `.flash_attention`; per llama-server role (`chat`, `embed`,
`vision`) `engines.<role>.gpu_layers` (`all` or `0`, where the model runs);
the coding engine's own keys (CODE-STACK-01 S2): `engines.coding.keep_warm_minutes` (15; minutes loaded after the last request, live), `.thinking_budget_ceiling` (2000 tokens, the server's `--reasoning-budget`), `.slots` (0 = 2 on p128, 1 on p64) and `.context_length` (131072, stepped down when memory is short);
and per role a `url` binding,
`engines.<role>.host_url` and `engines.<role>.expected_version`, for a
server the person already runs.

The machine class and every fit answer are sized from this budget, so 50
percent of 128 GB answers like 64 GB.

## Media watches (STACK-WATCH-01)

Owner-approved 2026-11-28. A watch is one podcast feed address. Home registers the address and holds who follows it and who skips ads;
the Stack owns the schedule and the downloads and never learns a person. Everything is keyed by the normalised feed address (lowercase
scheme and host, default port and fragment dropped), so registering the same feed twice is the same watch.

| Route | What it does |
|---|---|
| `POST /stack/v1/watches` | Body `{ feedUrl, intervalMin?, backfill?, userAgent? }`. `intervalMin` is 30, 60 (default), 360 or 1440. `backfill` is 0 to 10 (default 1): the newest episodes analysed on the first check; older ones are recorded as `skipped` and never downloaded. Answers 200 `{ watch }`; a repeat updates the interval and returns the same watch. 422 with a plain sentence for an address that is not http or https. |
| `GET /stack/v1/watches` | `{ watches }`. |
| `GET /stack/v1/watches/{id}`, `GET /stack/v1/watches/status?feedUrl=` | `{ watch, episodes }`: the newest 50 episodes, then every older episode the Stack was asked to work on (any state but `skipped`, at most 200), so a caller that asked for an old episode can follow it to `ready`. By feed address answers 404 when none, so Home needs no ids. |
| `PATCH /stack/v1/watches/{id}` | `{ intervalMin?, enabled? }`. Switching off stops the poll, cancels the running job and puts that episode back in the queue; nothing downloads while it is off. |
| `DELETE /stack/v1/watches/{id}` | Stops polling, cancels the running job, forgets the episode rows. Segment records and stored files, which belong to the file hash, stay. |
| `POST /stack/v1/watches/{id}/check` | Check now. 202 `{ watch }`; while a check is already running that running state is returned and no second check starts. 409 when the watch is paused or watching is switched off. |
| `POST /stack/v1/watches/{id}/episodes/retry` | `{ guid, enclosureUrl?, title? }`. Puts a `failed` or `skipped` episode in the queue and answers 200 `{ episode }`. When the guid is not in the watch (the feed lists only its newest episodes) and `enclosureUrl` is an http(s) address, the episode is added from those details and queued like any other. 409 when it is already waiting, running or finished; 404 when the watch has no such episode and no `enclosureUrl` was sent. |

`Watch` is `{ id, feedUrl, intervalMin, enabled, lastCheckedAt, nextCheckAt, state: idle | checking | backoff, failCount, lastError, title? }`.
`WatchEpisode` is `{ guid, enclosureUrl, title, publishedAt, state: queued | downloading | transcribing | detecting | ready | failed | skipped,
percent (0 to 100 within the current step, null when the step reports none), fileSha256, reason, fix: { label, action } | null, updatedAt }`.
`ready` means a media-segments record exists for `fileSha256`: `GET /stack/v1/segments/{sha256}` works, and
`GET /stack/v1/segments/{sha256}/source` streams the stored copy. `GET /stack/v1/segments/{sha256}/transcript` hands over the timed words (`{ segments: [{ start, end, text }] }`) while the Stack still holds them in memory (the last 8 files, 2 hours; never on disk, per rule 6a): Home takes it right after adoption and keeps it with the person's data, and a 404 means it is gone. A failed episode carries a plain `reason` and `fix` `{ label: "Try again", action: "retry" }`.

**Schedule.** One tick loop every 30 seconds. A watch is due when it is enabled, the global switch is on and its `nextCheckAt` has passed.
A check fetches the feed with the same address rules as the media fetch (public addresses only, pinned per hop, standard ports, five
redirects, 30 seconds, 5 MB, text or XML only), reads RSS 2.0 with the iTunes tags, and queues each new guid. After the first check at most
10 new episodes are queued per check; the rest are `skipped`. A failure sets `failCount`, `state` `backoff`, a plain `lastError` and a wait of
5 minutes doubling to a 6 hour cap; a good check clears it and schedules the next one `intervalMin` later. A watch never has two checks at once.
**Episodes.** Each queued episode becomes a `media.segments` job (`{ url, showKey: <watch id>, fetch.userAgent? }`, caller `dev`) on the existing idle lane, so
admission, residency and the 250 MB rule are the ones every media job follows. `stack.watches.max_concurrent` (default 1) is how many the watch
service hands over at once; the lane itself runs one at a time. The job's percent is mapped to the episode: 0 to 14 `downloading`, 15 to 69
`transcribing`, 70 and up `detecting`, each as 0 to 100 within its step. A refusal that only means "not now" (the queue is full) leaves the episode queued, with a `reason` that says why it has not started; the reason clears when it starts.
A failed episode is tried once more by itself 15 minutes after it failed (once per run of the Stack, only for a failure in the last 7 days and an enabled watch); after that it waits for a retry call.
**Restart.** Watches and episodes are rows in the Stack's database. An orderly stop (shutdown or update) cancels the running jobs and puts their episodes back in `queued` first, so the engines stopping under a job is never recorded as a failure. On start an episode left in a running state goes back to `queued`, a check
that was running is forgotten, and each watch not in backoff is due one interval after its last check.
**Events.** `watch.episode` `{ watchId, feedUrl, guid, state, percent, fileSha256, reason }` on every state change (a change of percent only
from 2 points up; episodes recorded as `skipped` are not announced one by one) and `watch.checked` `{ watchId, feedUrl, newEpisodes }`.
**Settings.** `stack.watches.enabled` (default on; off stops all checks and downloads and cancels running ones, nothing is forgotten) and
`stack.watches.max_concurrent` (1 to 4). **Privacy.** Row `media-watches`: the only outbound requests are to the feed and episode addresses a watch names.

## The privacy rows

`GET /stack/v1/privacy` returns the Stack's outbound endpoints as data
in the org's "what leaves the house" shape (`{ what, when, carries,
receiver, setting }`), and Home's privacy page renders them beside its
own. The rows the Stack declares:

| What | When it happens | What it carries | Who receives it | Setting |
|---|---|---|---|---|
| Checking for engine and model updates | On by default (off when update checks are switched off in Settings), then when Home's schedule calls the check | A `GET` with `If-None-Match` and `User-Agent: maipai-stack/<version> (<os>-<arch>)`, no query string or identifier | The Catalog's signed index on GitHub | `stack.updates.enabled` |
| Checking whether a program the Stack installs (llama.cpp, for the chat engine) has a newer release | On by default (off when update checks are switched off in Settings): at most once every 12 hours, and when Home calls the update check. Nothing is downloaded or installed by it | One `GET` of the program's latest public release record with `User-Agent: maipai-stack/<version> (<os>-<arch>)`, no query string or identifier; only the release tag is read | GitHub's public release API (`api.github.com`) | `stack.updates.enabled` |
| Checking whether the Stack itself has a newer release | On by default (off when update checks are switched off in Settings): at most once every 12 hours, and when the admin page or Home calls the check. Nothing is downloaded by the check; an update is a separate button that downloads that release's build and checksum list from GitHub (`github.com`) and verifies the checksum before unpacking | One `GET` of the `getmaipai/stack` latest public release record with `User-Agent: maipai-stack/<version> (<os>-<arch>)`, no query string or identifier; only the release tag and file names are read | GitHub's public release API (`api.github.com`); the update itself comes from `github.com` | `stack.updates.enabled` |
| A message to the admin's own Telegram bot chat | Only after the admin adds and keeps on a Telegram notifier, and only for an event the admin left on | The notice text from the Stack's catalog and the Stack's name unless short messages is on; no personal data, no log text. The bot token and chat id are encrypted on this computer | Telegram's bot API (`api.telegram.org`), a third party the admin chose | the notifier's pause switch |
| A message to the admin's ntfy topic | Only after the admin adds and keeps on an ntfy notifier, and only for an event the admin left on | The notice text and the Stack's name unless short messages is on, as message body and title | The ntfy server the admin typed in | the notifier's pause switch |
| A message to the admin's own webhook address | Only after the admin adds and keeps on a webhook notifier, and only for an event the admin left on | One JSON `POST` with the notice text, level, time and (unless short messages is on) the Stack's name, signed with the admin's secret when set; link-local addresses are refused | The address the admin typed in | the notifier's pause switch |
| An email to the admin through the admin's own mail server | Only after the admin adds and keeps on an email notifier, and only for an event the admin left on | The notice text as a short plain-text mail over TLS only | The SMTP server the admin typed in | the notifier's pause switch |
| Downloading a model or an engine build | Only when Home installs one or applies an update, or on a Mac with `stack.engines.chat.engine` set to `omlx` (an admin's choice; `auto` fetches nothing): once in the background at start, for the pinned MLX build of the chat model (ENGINE-MLX-01) | The name of the pinned file | Hugging Face or the mirror declared in `stack.updates.model_host`, and GitHub for engine archives, straight from this computer | `stack.engines.chat.engine` for the background fetch (leave it on `auto` or `llama-server` and nothing is fetched); otherwise none: an explicit action |
| Splash chat's local prefix cache | Only while Splash chat is running; its bounded local SSD cache is emptied at every launch | Nothing leaves this computer; files stay under the Stack data directory and Splash runs offline | No network receiver | `stack.engines.chat.engine` = `splash` |
| Downloading pinned wakeword assets for a robot | Only when Home asks the Stack to install one through a model download job | The pinned asset filename; no household or person data | GitHub releases for openWakeWord and MaiPai Bot, straight from this computer | none: an explicit action |
| Reading a model's provenance before install | Only when Home asks to install a model by repository | The repository name, then its immutable revision and file list | Hugging Face or the declared mirror | none: an explicit action |
| The first part of a model file's header, or a model repository's file list and configuration file, read to size it before download | Only when a person asks whether a model will fit, before any download | The model file's address or repository name and revision; its file list and configuration file; nothing about the household or any person | Hugging Face (`huggingface.co`), with content redirected to `us.aws.cdn.hf.co` | none: an explicit action |
| Building the offline score transcription environment | Only when Home installs Score transcription or its first request builds it | The pinned Python package names and hashes; the audio stays on this computer and the worker has no network access | The Python Package Index, straight from this computer | none: an explicit action |
| Building a Python engine's environment (the packages the voice engines, Pocket TTS and the MLX voice, ComfyUI and the oMLX chat engine run on) | Only when Home installs the voice or image engine, in the background at start on a Mac whose chat engine setting is `omlx` and has no environment yet (ENGINE-MLX-01), and again when the Stack updates it | The names of the pinned packages and their hashes; uv, the tool that fetches them, comes from GitHub and sends nothing else | The Python Package Index, straight from this computer, and GitHub for the uv build and the oMLX release wheel | none: an explicit action |
| Fetching a video or audio file from a link a person pasted, or from a source a person follows (`media.fetch`, yt-dlp) | Only when Home submits a `media.fetch` job: when a person pastes a link, then each time a followed source is polled (its own interval, a few items per check, a pause between requests). A site that answers with too many requests or a sign-in wall four times is left alone for 30 minutes; only a person's own request goes through while it rests | A request to the site the person named, as a browser's tool would make it: the link, one ordinary client identity, and cookies only when the owner added a cookies file in Home, and never for YouTube. Nothing about the household or any person | The site named by the link, straight from this computer; the Stack has no list of sites and never contacts one by itself | none: per source in Home |
| Checking podcast feeds Home registered and fetching their new episodes (`media-watches`) | Only while a watch exists and `stack.watches.enabled` is on: one feed request at each watch's interval (30 minutes to a day, slower after a failure) and one audio fetch per new episode | The feed or episode address and `User-Agent: MaiPai-Stack/1` (or the one Home registered); nothing about the household or any person | The host the address names, straight from this computer | `stack.watches.enabled` |
| Downloading the pinned ffmpeg and ffprobe builds | Only the first time a media job needs them, or when the Stack's release pins a new build (there is no version check) | The name of the pinned archive; nothing about the household | GitHub releases of jellyfin-ffmpeg, straight from this computer | none |
| The voice engine asking Hugging Face for its weights and voices | Each time the voice engine starts (it asks for the voice-cloning weights, and reads the pinned copy on this computer when the ask is refused without a token), and when a person picks a voice the computer does not hold yet | The file's name, and the Hugging Face token from settings when one is set, so the cloning weights can be read | Hugging Face, straight from this computer | `stack.engines.tts.hf_token` |
| Classifying a sound-event audio window | Only when a caller posts at most four seconds to `POST /v1/audio/events` | Raw mono PCM16 is classified locally; audio and results remain in request memory and are discarded | The local Stack speech worker; nothing leaves this computer | none |
| A coding sandbox reaching a website the household's admin allowed | Only when Home creates a sandbox for an adult and sends a non-empty `network_allowlist` (Home's `coding.network_allowlist`, adult-set, default empty = no network at all). The machine's network lock lets it reach only the Stack's proxy on the sandbox gateway address; nothing else leaves it | The request the program in the machine makes to a listed site, passed through unchanged: plain `http` requests are forwarded, `https` is a tunnel the proxy never opens (no interception). Only ports 80 and 443; only exact host names from the list (`www.` and the bare name count as one); a name that resolves to a home-network, loopback, link-local or metadata address is refused. The Stack logs host names and counts of allowed and refused requests, never a URL, path, header or body | The listed site, straight from this computer (not through a network route yet) | `coding.network_allowlist` in Home |

Nothing else leaves the machine. Adding or changing an outbound
endpoint adds or changes a row here and in the route in the same
commit, and the backend suite (from the step 4 rewrite of the refocus)
carries a test that fails when a fetch target exists without a row.

## The precious-state declaration

`GET /stack/v1/backup` returns spec `PreciousState`
(`precious-state.schema.json`): `{ data_dir, paths: [{ path, mode:
include | exclude, what, why }] }`, the paths Home's backup takes and the
reason for each. Today: `data/stack.db` (settings
values, model provenance, measured peaks, open health items:
`include`), `data/keys/` (`include`), `data/models/` and `data/engines/`
(rebuildable from their pins: `exclude`, with the sentence Home shows).
Home takes, encrypts, schedules and restores the backup (org
`BACKUPS.md`); the Stack only declares.

## Install and service hand-off

Home's installer installs the Stack for Home. Since 2026-11-21 a person may also install it alone, with no Home, through `scripts/install.sh` (see [dev/installer.md](dev/installer.md)).

What Home's installer does, in order: it places the `maipai-stack`
binary for the platform; it creates the Stack's data directory
(`STACK_DATA_DIR`, owner-only) beside Home's own; it runs
`maipai-stack install-service` (launchd `com.maipai.stack` on macOS,
`systemd --user` on Linux) with `STACK_DATA_DIR` and `PORT` set, which
writes the unit file (a LaunchAgent plist, or a `systemd --user` unit
of `Type=notify` the daemon answers with `READY=1` and the watchdog
beat) and starts the service; it waits for `/healthz`
to answer with the version it shipped; and it runs the first readiness
check (`POST /stack/v1/check`) after the first engine and model are
installed, so the Engines page opens with a real result rather than a
guess. The service
unit has `RunAtLoad`, restart on failure with a 30 s throttle, and logs
under `<data>/logs/`. `maipai-stack start`, `stop`, `status` and
`uninstall-service` (optionally `--remove-data`) operate the unit. Exit
codes: 0 clean stop, 1 fatal error (logged), so the service manager's
restart policy is the outer watchdog and Home's watchdog is the one
above it (org `SERVICES.md`). The Stack updates when Home's release
ships a new binary; Home stops the service, replaces the binary, starts
it, and reads `/healthz` for the new version.

## Instant chat: the judge role (INSTANT-02, 2026-10-17)

A chat model that reasons on every turn has no Instant mode, so Home sends an Instant turn to
the `judge` role instead: `POST /v1/chat/completions` with `"model": "judge"` and `"chat_template_kwargs": {"enable_thinking":
false}`. No new role, route or memory: from p32 up the judge is the resident Qwen3 4B Q4_K_M and answers on the same route,
with its own identity headers (`x-maipai-model: Qwen3-4B-Q4_K_M.gguf`). Home decides whether a separate fast model exists by
reading `GET /stack/v1/roles`: the judge's `model.id` differs from chat's (on p16 the judge is the chat model, so there is no
Instant model and the 8B's own `enable_thinking` switch is the Instant mode). The engine runs several slots, so a turn does not
queue behind background judge work.

Measured 2026-10-17 on the Studio (live Stack, port 8770, Qwen3 4B judge, three trials each): time to first text for "hello" is
0.03 to 0.04 s alone and 0.04 to 0.13 s during a 600-token background generation. During a cold 8,000-token prefill on another
slot it was 1.5 s once and 0.05 to 0.15 s after that (prefix cached).
Context: the judge launches with a 40960 window, so Home falls back to chat when an Instant turn's history would not fit.

## MaiPai Bot

Bot runs Home's platform code on the robot, so it consumes the Stack
exactly as Home does, against its own local Stack on the Linux ARM
profile: `chat`, `embed` and `judge` as spawned `llama-server`
processes with the pins and flags Bot's design names (`taskset`,
`--cache-reuse` on chat and not on the judge, `enable_thinking:
false`). Speech stays the body's: STT, TTS, wake word, voice activity
and speaker evidence run in the body's one speech process over
`spec/voice/`; the Stack registers it as a `managed` engine holding
`stt` and `tts` so the identity contract holds and the household
runtime addresses speech the same way on both nodes. The body's power
and thermal budget is an admission input to the robot's governor
(GOV-01). Generation is unavailable on the robot and the Stack says so
per role. The two Stacks never talk to each other; pairing is between
the two household runtimes.

## MaiPai Catalog

The Catalog's `model` packages are the Stack's model source: signed,
with source, revision, checksum, licence and role declared, published
as the signed index at
`https://github.com/getmaipai/catalog/releases/latest/download/model-index.json`.
The Stack reads it only through the update check (on by default, off in Settings) and installs
nothing without Home's explicit call. Engine builds are not community
packages, so the Catalog carries them as one hand-maintained index
(`engines/index.json`: name, upstream build tag, platform, arch, url,
sha256, size, licence, extra archives, notes), published at
`https://github.com/getmaipai/catalog/releases/latest/download/engine-index.json`
as a signed envelope in the package index's shape with a thirty-day
expiry (STACK-97). The Stack reads it with the same conditional GET as
the model index, keeps the document as received, takes the newest
build for this platform as "available" against the `current` link's
tag, and treats an expired index as unknown. The pins this build ships
(`backend/src/lib/engineCatalog.ts`) are what installs at first run
without the index; their tags are the same upstream build tags, so
installed and available compare directly. Verifying the envelope's
signature against the Catalog's release key waits on that key existing
(the Catalog's release-signing item).

## MaiPai Go

Go never talks to the Stack. It talks to Home (or to Bot when Home is
unreachable), which owns identity and renders the UI schema.

## Components: install and uninstall (COMPONENTS-01)

`GET /stack/v1/components` lists every installable part as one row: `{ id, label, summary, group (chat, voice, pictures, video, music, tools, loras),
kind (model, lora), superseded_by (catalog component ids that replace it), state (installed, installing, notInstalled, failed), size_bytes (on disk now, models plus their engine environment, null when
nothing is installed), download_bytes (what an install would still fetch), full_bytes (a fresh install, for the setup estimate), requirement
(required, optional, unsupported) with requirement_reason, last_used_at, used_by, depends_on, job, percent, failure, can_install, install_block,
can_uninstall, uninstall_block }`, and beside the rows `{ tier, free_disk_bytes, disk_margin_bytes, installed_bytes }`. The tier, the `required` set and
`free_disk_bytes` come from the install plan's own sizing, so the setup wizard and this list never disagree. `install_block` and `uninstall_block` are
sentences for the person (not enough room, needs more memory, "Chat is using this model").

A component is what a household member would name, not a file: Z-Image-Turbo (id `z-image-turbo`, about 33 GB, `optional` on p128 only), FLUX.2 Klein 4B,
the Video model, Picture tools, each voice, the wake word, each chat model (its picture reader included) and each household LoRA (`lora.picture.<id>`,
`lora.video.<id>`, removable, never installable here).

`POST /stack/v1/components/{id}/install` is one job of kind `component.install` (`input: { component, model }`, role of the part): the pinned files,
then the engine environment. It answers 202 `{ job, component, joined }` (a second call joins the job), 200 `{ job: null, already_installed: true }`,
404 `unknown_component`, or 409 `not_available` / `not_enough_space` (a download plus `disk_margin_bytes` must fit the data volume). A failed job raises
the Repairs item `component-install-failed.<id>` whose fix `retry_download` starts the install again; the item clears when it lands.

`DELETE /stack/v1/components/{id}` removes the model records, their hub-cache files (a blob only when no other snapshot points at it) and the engine
environment when no other installed component runs in it, then answers `{ component, freed_bytes, removed }`. Removing what is not installed answers
`removed: false`. 409 `in_use` (a request or job is using it, or it is still installing), `required` (Home installs it on this tier), `chat_model_in_use`
(chat's selected model) or `only_chat_model`: the error is a sentence saying what to do first. The Stack never leaves chat without a model.

`GET /stack/v1/tidy` plans removal from live component and model-store state and returns `{ reclaimable_bytes, items: [{ id, kind, bytes, reason, blocked }] }`.
Kinds are `superseded`, `orphan_folder` and `partial_download`. A top-level folder is known by name when its id appears in any catalog/component pin, model record or model manifest; the `hub`, `manifests` and `store` layout folders are always preserved. Replaced models wait until a successor is installed, the role is ready, and the configured
`stack.storage.tidy_grace_hours` has elapsed (default 24). A model stays blocked while required by the tier, selected by a role setting, loaded, used by
a running or queued job, or depended on by an installed LoRA. An unknown folder is an orphan only when no record or manifest references a file inside it and it has passed the same grace period. Active installs and downloads protect their model folders and partial files; stale `.part` files are eligible after seven days only when no job is active for that model. The response says when a grace period ends and names each blocker.

`POST /stack/v1/tidy` accepts `{ dry_run?: boolean }`, defaulting to true, and returns `{ dry_run, removed, skipped }`. A real run removes superseded
components through the same removal operation as `DELETE /stack/v1/components/{id}`. Folder and partial-file cleanup resolves and confines paths to the
models tree, refuses symbolic links and record or catalog references, and reports a retryable skip if removal fails. The Stack logs each successful
removal with its id, byte count and reason. A real tidy run is blocked from deleting orphan folders if it would remove more than three folders or 25 GB in one run. The existing `POST /stack/v1/storage/sweep` prunes orphaned blobs, then runs tidy for real; Home's current
sweep schedule therefore handles both.

## Parts: one list by audience, install and uninstall by id (PARTS-API-01)

`GET /stack/v1/parts?audience=adult|minor` returns `{ audience, parts }`, one row per declared part, excluding household LoRAs. Optional `kind=model|tool|engine` and `category` filters narrow the rows; unknown values return an empty list. Adult rows use the declared label and description, except minor-only parts are hidden. Minor rows use neutral labels, empty descriptions and omit every adult-only part. `enabled` and effective `priority` come from the household choices Home pushes; `update.available` is true for ready models and the applicable engine when the checked Catalog index offers a different revision. Listing reads current state and starts no work. Engine rows have `kind=engine`, are always enabled, and cannot be installed or removed directly. Their `required_by` lists the parts that run on them.

`PUT /stack/v1/parts/choices` accepts the spec's `StackPartChoices` object: each category has an `order` array and an `off` array. Home is the sole writer of this pushed value, which the Stack stores once as `parts.choices` in `meta`; it stores no household data. Listed ids in `order` take the first positions, then shipped priorities continue after them. Unknown or category-mismatched ids are ignored. Turning off an engine returns 400 `engine_has_no_switch`; turning off a part required by another enabled part returns 409 `required_by` naming the dependents. Engine parts have no switch: the Stack runs an engine while any part that needs it is on.

Part state maps component `installed` to `ready`, `notInstalled` to `missing`, and preserves `installing` and `failed`; `requirement=unsupported` takes precedence. Size, download progress, install and uninstall permissions, and licence-needed state come from the component view. `fits` uses the tier candidate list for each level; parts without a candidate fit all levels. Unsupported parts fail every level with the component's requirement reason; when no profile can be proposed, candidate parts fail every level with "This computer is too small for this part."

`POST /stack/v1/parts/{id}/install` starts or joins the existing component install job and returns `{ job, part, joined }` (202), or `{ job: null, part, already_installed: true }` (200). The optional strict body accepts only `accepted_licence` and `accepted_by`. Caller supplied URLs and checksums are rejected; the Stack owns pins. Errors use the component error codes and statuses. Engine installation returns 409 `engine_part`: an engine installs with its first part. `DELETE /stack/v1/parts/{id}` returns `{ part, freed_bytes, removed }`; unknown ids, including `lora.*`, return 404. Removing an engine returns 409 `engine_part`; removing a required part returns 409 `required_by` naming the dependent parts.

Each row includes `update: { available, version }`. For a ready model, `available` is true only when the checked Catalog index names a different revision; `version` is that revision. `llama-server` reports its pending Catalog tag. Other engines and tools report no applicable update.

`POST /stack/v1/parts/{id}/update` applies an available update by part id. Model updates run as `part.update` jobs; a duplicate request joins the running job. The Stack stages and verifies the new model under a revision-specific path before switching the record. A failed apply restores the installed record, removes the stage, and raises one health item with a “Try again” repair. `POST /stack/v1/parts/{id}/rollback` restores the previous model file or engine build when one is recorded. The prior model's revision, path, checksum and size live in `meta` as `parts.<id>.previous`; its file stays on disk until a later successful update replaces it. The engine keeps its previous build using its existing engine update record.

Both routes take identity from the path. A request body with any key is rejected; callers cannot supply a URL or checksum.

The components, models, model catalog, tier candidates, capabilities and install-plan routes are deleted in the second landing with Home.

## Model choices: one read and the writes behind it (CHOICES-API-01, 2026-11-21)

The Stack stores every model choice: the model per category, level and hardware profile, the order, the off list and the role switches. Home and the Stack's admin page are two views over these routes; Home keeps no model preference of its own and only adds who may use a level. All routes are under `/stack/v1/choices`, additive, guarded like every other write (loopback checks, then Home's token or the admin session with its CSRF header). Design and stored keys: [dev/choices.md](dev/choices.md).

| Call | Does |
|---|---|
| `GET /choices` | The whole page in one read: per category the role switch and priority, `candidates[]`, `order`, `disabled`, `tiers[]` and the picks saved per `profiles[]`; the top level adds `unused` (count and bytes) and `migration`. Starts no work |
| `PUT /choices/{category}/{tier}` | Choose the model for a level. Body `{ model, options?, profile?, install? }`; `model` may be `recommended` (clear) or `off` (switch a level off, never Standard). Starts the download of a missing model first |
| `PUT /choices/{category}/order` | Body `{ order, off? }`: the category's model order and off list, stored as `parts.choices` (the same value `PUT /parts/choices` writes) |
| `POST /choices/recommended` | Body `{ dry_run? }`: writes the recommended pick for every level and the recommended role switches (as `profiles/apply` mode `custom_recommended`), starts the missing Standard and Reduced downloads, never removes anything |
| `GET /choices/unused`, `POST /choices/unused/remove` | Installed models no level, order or setup binding uses, and their removal; each id is judged again at removal time |
| `POST /choices/add-model` | Body `{ source, file?, tier?, use? }`: read a Hugging Face link, store the record, start the checked download and select it |
| `POST /choices/migrate` | The one-time import of Home's old values |

Categories: `chat`, `coding`, `pictures`, `video`, `music`, `voice`, `stt`, `embeddings`, `vision`, `wakeword`, `stems`. A category without levels has one, `standard`. Reduced exists for chat and voice; Boost and Max for chat, pictures, video and music. `role` accepts Home's words (`image`, `tts`, `videos`, `embed`) where a category is named in a body.

Each candidate carries what a page prints and searches, so no page shows a raw catalog field: `label`, `summary` (one plain sentence), `family`, `version` (as people say it, for example 3.8), `quantization` (plain words) with `quantization_raw`, `license`, `repo`, `engine`, `role`, `size_bytes` (on disk when installed, else what installing downloads), `download_bytes`, `min_profile` (plain words) and `min_profile_id`, `peak_bytes`, `state` (`installed`, `installing`, `notInstalled`, `failed`, `unsupported`) with a plain `reason`, `enabled`, `rank`, and `search_text`: the lowercase text of label, id, repo, family, version, quantization (plain and raw), licence, summary, engine and role, for one search box. A level row says `chosen` (the model in use), `chosen_by` (`household`, `recommended`, `off`, `none`), `options[]` (every model with `fits` and the plain refusal), and `recommended` with its `why`. A saved pick that is no longer offered shows a `problem` sentence and the recommended model runs. Each level row also has `running { active, model, answering, reason }`: the model that answers now, whether it is the chosen one, and the plain reason when it is not (not installed yet, does not fit, starts at the next restart). `GET /stack/v1/roles` carries the same facts per role as `choice`. A stored choice is the model that runs; the precedence and what each category reads are in [dev/choices.md](dev/choices.md), "What runs".

Refusals are `{ error, code }` with a plain sentence: `unknown_category`, `unknown_level`, `no_such_level`, `unknown_model`, `not_offered_here`, `does_not_fit` (the fit decision's own sentence), `unsupported`, `not_runnable_at_level` (Max or Boost chat with a model coding mode cannot start), `unknown_option`, `standard_cannot_be_off`, `computer_too_small`, `duplicate_ids`, `required_by`, `engine_has_no_switch`, and the component install codes (`not_enough_space`, `licence_required`, `not_available`). A Standard voice pick sets `stack.voice.engine` and a Standard chat pick sets `stack.engines.chat.model` once the model is installed; the setting and the pick are one value in both directions. A running chat, speech, embeddings or vision engine is swapped to the new model without restarting the Stack, and the voice engine restarts when no request is running (`applied`, `pending_restart`, `note` say what happened; `pending_restart` means it waits for a request or a mode to end). A picture or clip request that names no model runs the level's chosen model, and answers 409 `level_off` when the household switched that level off.

`POST /choices/migrate` takes `{ dry_run?, slots[], orders[], features[], added_models[] }` (Home's `engines.<role>.tier.<tier>.model`, `engines.<category>.order`, feature switches, added chat model records). Each value answers `accepted`, `unchanged` or `refused` with a reason; `refused[]` is returned so Home keeps and shows those values. The Stack marks the migration done (`migration.done` on the read); a later call answers `already_done` and reads and writes nothing.

## Image tools (IMAGETOOLS-01)

`POST /v1/images/edits` (multipart: `image`, `operation` = `remove_background` | `erase` | `upscale` | `resize` | `depth`; depth returns a same-size grayscale PNG from Depth Anything V2 Small, near white and far black; `mask` for erase, white is
removed; `scale` 2 or 4; `width`, `height` or `factor`; `engine` = `auto` | `vision` | `isnet`; `timeout_ms`) answers like
`/v1/images/generations`: 200 `{ created, job, data: [{ b64_json, width, height, content_type, operation, engine, model, ms }] }`, or 202 with the
job id when it runs past `timeout_ms`; `GET /v1/images/edits/{job}` returns the PNG (kept in memory about 10 minutes).
`operation=face_landmarks` (Mac only, Apple Vision) finds where the largest face is: `data[0].face` is `{ found, box: {x,y,w,h}, left_eye: {x,y}, right_eye: {x,y}, mouth: {x,y}, confidence, compute_ms }`, every number a fraction of the picture from the top left, left and right as seen in the picture. A picture with no face answers `found: false` with the other fields null and confidence 0, never an error. It returns no picture (no `b64_json`), reads no age, identity or gender, and keeps nothing; on a Mac without the finder it answers 422 `face_unavailable`. The same `face` rides on the finished job's `images[0]`. Refusals carry `error` (what
happened, what to do) and `code`: 413 `too_large`, 422 `mask_required` `mask_empty` `mask_too_big` `no_subject` `bad_scale`, 503 `model_missing`
`no_memory` `setup_failed` `unsupported`, 500 `failed`. Limits in megapixels: remove background and erase 25 in, upscale 6 in and 36 out, resize 36 out.
`GET /stack/v1/image-tools` returns `{ image_tools: { state, phase, vision, models: { isnet, lama, esrgan, depth }, limits, operations, reason } }`.
The worker is one Python process that starts on the first edit and exits after about two minutes idle; it holds a pinned 4 GB governor admission
while it lives. Pictures, masks and results are never logged or written beyond the request. Design: Home `docs/design/image-tools-2026-10-17.md`.

## Talk frames (TALK-06)

`POST /v1/images/talk-frames` makes still mouth and eye pictures from one portrait, for a talking companion to play back in time with speech. Multipart:
`image` (PNG, JPEG or WebP, at most 16 megapixels and 40 MB), `lip` and `eye` (comma-separated openness ratios, each 0 closed to 1 wide, at most 12 values
per list and at least one in all; for example `lip=0,0.3,0.7&eye=0`), optional `timeout_ms` (default 120000). It is a job like `/v1/images/edits`: 200
`{ created, job, sourceEye, sourceLip, frames: [{ kind, ratio, width, height, content_type, ms, url }] }`, or 202 with the job id when it runs past
`timeout_ms` (poll `GET /stack/v1/jobs/{id}`: its result holds `frameCount`, `width`, `height`, `sourceEye`, `sourceLip`). Frames are in the order sent:
every lip ratio first (the picture's own eye openness), then every eye ratio (its own lip openness). `sourceEye` and `sourceLip` are the picture's own
measured ratios (a ratio equal to the picture's own changes nothing). Fetch each PNG from `GET /v1/images/talk-frames/{job}/{index}`: the input
picture's size, no metadata, kept in memory for ten minutes, then dropped (404 `expired`). Refusals carry `error` (what happened, what to do) and `code`:
413 `too_large` ("This picture is over 16 megapixels. Choose a smaller picture."), 422 `no_face` ("No face was found in this picture. Choose a picture
where the face is clear."), `bad_ratio`, `too_many_ratios`, `bad_image`, 503 `model_missing` `no_memory` `setup_failed` `unsupported`
`engine_unavailable`, 500 `engine_failed` `failed`.

MAKER-B2 additions (additive; every field above is unchanged). The 200 body (and the finished job's frames) also carry face landmarks from the 203-point
`landmark.onnx` (MIT; the licence table lists it as one of the six pinned MIT weights; Apple Vision only finds the face rectangle, never the landmarks):
`sourceLandmarks` for the input picture and `landmarks` on every frame, each `{ outerLips, innerLips, nose, contour, points }` with `[x, y]` pairs in the
returned frame's own pixels (the input picture's size). `outerLips` is 36 points (model indices 48 to 83), `innerLips` 24 (84 to 107), `points` all 203. (Until 2026-11-11 the coordinates were mapped through the crop transform twice and sat about 1.32 x + 180 off the picture; they are now in the input picture's own pixels, measured on a 1024 px portrait: eye centres within 2 px of the real ones.)
`nose` is 13 points (the sides 186 to 195 and the centre line 200 to 202 of the model's 203-point layout) and `contour` is 37 points round the jaw and cheeks (108 to 144), both read off a real run; the lip ranges (outer 48 to 83, inner 84 to 107) were confirmed on it too. `points` still returns all 203. A
frame whose face the finder does not find carries `landmarks: null`; an older worker leaves both fields `null`.

Install plan: Talking pictures is listed in `GET /stack/v1/install-plan` (`disk.rows`, id `talking-pictures`, "Talking pictures (LivePortrait)", recommended, MIT
licence in its note, with its engine row `engine:liveportrait`, about 1.5 GB, built on first use) and its six weights are in `optional_models` as pull bodies.
Nothing downloads until Home posts them. Readiness for the talking-pictures work is reported on `GET /stack/v1/image-tools` as `talk_frames`; the `image` role itself is unchanged (a missing optional engine must not disable every other picture feature), and Home's companion maker checks `talk_frames` before it offers Make.

The engine is LivePortrait (KwaiVGI, MIT) at one pinned commit, patched when the environment is built (`backend/src/liveportrait/liveportrait.patch.txt`),
and six MIT weights pinned by revision and sha256 (about 607 MB). The research-only face finder LivePortrait normally downloads is never installed:
faces are found by Apple Vision through a small helper the Stack compiles once (`facefind.swift`, a system API with no model file), then by MediaPipe
(Apache-2.0) when Vision finds nothing, and the 203-point `landmark.onnx` runs on the crop. It runs on the Mac's GPU (PyTorch MPS); there is no CPU
fallback, and a machine without it reports the engine as not ready. The worker is one Python process that starts on the first request, keeps its models
for about two minutes idle (`LIVEPORTRAIT_IDLE_MS`), then exits; it holds a pinned 5 GiB governor admission while it lives (measured peak footprint 4.06 GB
with a 1024-pixel picture, 4.99 GB with a 16-megapixel one) and is stopped for memory like the other image workers. Home decides who may call and screens
every picture: the Stack makes no identity, face-matching, age or sexual-content decision, and no picture, ratio list or frame is logged.
`GET /stack/v1/image-tools` also returns `talk_frames: { state, phase, installed, environmentReady, models, modelsVerified, helperCompiled,
lastSuccessfulRun, limits, reason }`, and the `liveportrait` component (Engines page) carries the six pins.

## Talking head (TALKINGHEAD-01)

`POST /v1/videos/talking-head` makes a short clip of one portrait speaking one line of speech, for Home's "make this still talk". Multipart, in this order of
checking: `audience` (`adult` or `minor`, required, set by Home from the person's age band), `photo_consent` (`true`, required, set by Home once the person
in the picture agreed), `image` (PNG or JPEG, at most 16 megapixels and 20 MB, at least 128 pixels a side, one clear face), `audio` (a WAV file, 16 kHz,
mono, 16-bit, 0.5 to 30 seconds, at most 2 MB), optional `seed` (whole number), `head_motion` (0 still to 2; left out is the model's own large movement),
`with_audio` (`false` leaves the speech out of the mp4), `timeout_ms` (default 120000, at most 600000). The Stack holds no age or consent policy of its own;
it refuses a request that does not carry both, in that order, before any file is read, so a refused gate never starts the model: 422 `audience_required`,
`audience_invalid`, then `consent_required`.

It is a job on the video queue (kind `talking_head`, role `video`), the same shape as `/v1/images/talk-frames`: 200 `{ created, job, data: [clip] }` when
it finished inside `timeout_ms`, or 202 `{ created, job, data: [] }`; poll `GET /stack/v1/jobs/{job}` (its `status` runs `loading the model`, `making the
frames`, `putting the clip together`, `ready`; its result holds `frames`, `fps`, `width`, `height`, `seconds`, `bytes`, `ms`, `peakBytes`, `hasAudio`,
`seed`, `faceBox`), then `GET /v1/videos/talking-head/{job}` for the facts and `GET /v1/videos/talking-head/{job}/clip.mp4` for the file. Cancel with
`DELETE /stack/v1/jobs/{job}`: the engine process is stopped and its folder removed. A `clip` is `{ url, content_type, width, height, fps, frames,
seconds, bytes, has_audio, seed, face_box, ms, peak_bytes }`: H.264, yuv420p, moov box first, the picture's own size at 25 fps (the animated face is pasted
back into the picture; measured 640 by 640 for a 640 by 640 picture), `face_box` null today (the engine does not report one). The result waits ten minutes in memory (newest six), never on disk
(404 `expired`). Refusals carry `error` (what happened, what to do) and `code`: 413 `image_too_large` `audio_too_large`, 422 `bad_image`
`image_too_small` `bad_audio` `audio_too_long` `audio_too_short` `bad_seed` `bad_head_motion` `bad_timeout` and `no_face` ("No face was found in this
picture. Choose a picture where one face is clear and looks toward the camera."), 429 `queue_full`, 499 `cancelled`, 500 `engine_failed` `encode_failed`
`failed`, 503 `unsupported` `setup_failed` `no_memory` (the governor's own words).

One heavy job at a time: the job waits its turn in the video queue and asks the governor for 2 GiB (measured 0.93 GB peak footprint, 1.09 GB resident,
for a 4 second line on the Mac Studio, 2026-12-23). A run makes one short-lived engine process (measured 9.5 s wall for a 4 s line, cold or warm, in a 640 by 640 picture);
nothing stays loaded between requests. No picture, speech or clip is logged and no connection is opened during a run.

Install: the first request sets the engine up (`setting up talking pictures: weights`, `source`, `build`): it downloads one 0.28 GB weights file from the
pinned revision of its package repository and one pinned source archive, refuses either when its sha256 differs, and builds the audio.cpp command line
program with CMake and Apple's command line tools (Metal, one model; the first request including the install took 57 s on the Mac Studio). Both downloads go through the egress door (purposes
`model.download` and `engine.download`), the only time the model touches the network. The pins, limits, command line and output parsing are in
`backend/src/packs/talkinghead-f16/talkinghead.ts` and nowhere else; the service (`backend/src/talkinghead/talkingHead.ts`) and the route name the role.
`scripts/prove-talkinghead.sh` runs the whole path on a private Stack (own data folder, port 8773, never 8770).
Known limit: the route reads the whole multipart body before checking sizes, so the Stack's global request body limit (about 2 GB) is the real upper bound on an upload; the per-file limits above are checked right after.

## Look (LOOK-01)

`POST /v1/images/looks` takes multipart `image` (one JPEG, at most 2 MB), `source` (the caller's source id) and `detail` (`fast` or `detailed`, default `fast`). Fast returns one `LookResult`: household object labels with counts, scores and fractional boxes; light, a majority upper-wall colour when available, object and scene tags; `cost: { ms, tier: "fast" }` and `expires_in_s: 90`. Cached live tracks may appear with `stale: true` for up to 90 seconds. `detailed` returns 422 `detail_unavailable` until that tier is built. Refusals are `{ error, code }`: 413 `too_large`, 415 `not_jpeg`, 422 `detail_unavailable`, 429 `too_fast` (12 per source per minute), 503 `model_missing` or `no_memory`, 500 `failed`.

`GET /stack/v1/image-tools` includes `look: { state, models, reason }`. Install the separate Look component in Home's Engines page. It uses the existing `image-tools` Python environment and a 600 MB governor admission, and pauses while chat works. The JPEG travels as bytes over worker stdin and is decoded in memory. Nothing is stored or logged but counts and elapsed milliseconds. There is no route to retrieve a previous result. Design: Home `docs/design/look-component-2026-10-22.md`.

## Media service (MEDIA-STACK-01)

The Stack does the heavy media work for Home so Home never runs ffmpeg or yt-dlp itself: read a file's codecs, fetch a link a person chose,
convert to H.264 and AAC, make a thumbnail, a storyboard sheet and a short silent preview. Five job kinds on the ordinary job API; no media route
carries a file. Design: Home `docs/design/media-apps-blend-2026-10-17.md` sections 8, 12 and 14.

**How Home calls it.** `POST /stack/v1/jobs` with `{ kind, input }` answers 202 `{ job }`; poll `GET /stack/v1/jobs/{id}` (or follow `job.progress` and
`job.done` on the event feed) until `state` is `done`, `failed` or `cancelled`; `DELETE /stack/v1/jobs/{id}` cancels (queued or running). On `done`,
`result` holds the shape below. On `failed`, `reason` is a sentence for the person and `result` is `{ failure: { code, message, host?, quiet?,
quiet_until?, detail? } }`: branch on `code`, show `message`, put `detail` (the tool's last lines) under a Details disclosure.
A refused submit is 422 `{ error, code }` (the input is wrong: `bad_input`, `path_invalid`, `path_not_found`, `path_outside_roots`, `no_roots`) or 503
`{ error, code }` (`media_quiet_mode`, `queue_full`, or no code when the kind is unknown). Nothing is queued on a refusal.

**Folders.** Home reads library folders, so it declares them: `PUT /stack/v1/media/roots { read: string[], write?: string[] }` replaces the
declaration (saved under the Stack's data folder, so a restart keeps it; declare again whenever the library roots change). Each folder must exist and
may not be `/` or hold or sit inside the Stack's own data folder (422 `root_refused`, `path_not_found` or `path_invalid`). Every path in a job input
must be absolute, free of `..`, and, after symlinks are resolved, inside a `read` or `write` folder (the job folders below are always readable).
An output goes where `output_dir` says, which must be inside a `write` folder; without `output_dir` it goes into a folder the job owns, named by the
job id. Home reads or moves what it keeps, then calls `DELETE /stack/v1/media/outputs/{job}` (`{ released }`); folders nobody releases are swept after
7 days. Before any folder is declared, every media job is refused with `no_roots`.

**One lane.** All seven kinds share one idle-priority first-in-first-out queue (`taskpolicy -b` on a Mac, `nice -n 19` elsewhere): one media job runs at
a time, the rest wait with `state: queued` and `position`. At most 64 wait (a submit past that is 503 `queue_full`). A cancelled queued job leaves the
queue; a cancelled running job stops its tool and frees the lane at once; a crashed job never blocks the next; a job past its deadline (probe 3 min,
preview and companion clip 20 min, edit 30 min, fetch 3 h, transcode 12 min, setup 30 min) is stopped and fails with a sentence. The first job that needs a tool downloads and checks it
inside the job (`status` says so), which can take a couple of minutes on a slow link; `media.setup` does that ahead of time.

**Kinds.**

| Kind | Input | Result |
|---|---|---|
| `media.probe` | `{ path }` | `{ path, size_bytes, format, duration_s, bit_rate, has_video, has_audio, has_cover_art, width, height, video_codec, hevc_tag ("hvc1" or "hev1" for HEVC, else null), audio_codec, channels, sample_rate, projection, rotation, streams[{ index, type, codec, codec_tag, profile, width, height, pix_fmt, fps, channels, sample_rate, bit_rate, language, default, cover_art }], chapters[{ index, start_s, end_s, title }], tags{all, lower-case keys}, title, embedded_date (ISO date or year), created_at, source_url (the `purl` tag a fetch embeds), elapsed_ms }`. Failure `unreadable` when ffprobe cannot read the file. |
| `media.check` | `{ path, fps? (1 to 30, default 12), flow? (default false) }` | `{ duration_s, fps, frames, width, height, luma[], diff[], sharpness[], flow?: [{ at_s, dx, dy, zoom }], elapsed_ms }`. Decodes once at 256 px wide. Flow is a CPU block match on every other sampled grey frame; Home supplies all thresholds. Audio-only files fail with `bad_input`. |
| `media.verify` | `{ path, expect?: { shots?: [{ id, start_s, end_s, kind?: "moving" (default) or "held_still", line?, dialogue?: { speaker, text, language? } (the spec's StackClipDialogue; wins over `line`), sound? }], width?, height?, fps?, duration_s?, duration_tolerance_s?, has_video?, has_audio?, audio_channels? }, rules?: { blackLuma?, blackSeconds?, frozenDiff?, frozenSeconds? }, speech_tolerance? (0.3 to 1, default 0.8) }` | `{ verdict: "pass" \| "fail" \| "incomplete", incomplete_reasons[], checks: [{ check, status: "pass" \| "fail" \| "skipped" \| "info", shot_id?, other_shot_id?, at_s?, end_s?, value?, message }], shots: [{ id, start_s, end_s, kind, loudness_lufs, heard? }], overall_loudness_lufs, file, rules, elapsed_ms }`. VF-CHECK-01: checks the FINISHED file against the shot list. Each check is a row in `checks` (names: `shape.*`, `picture.black`, `picture.frozen`, `sound.silent`, `sound.quiet`, `sound.copied`, `speech.line`, `speech`). **Picture:** ffmpeg `blackdetect` and `freezedetect` on a 12 fps, 256 px grey copy, the same measurement Home's `CLIP_RULES` (IVY-QC-01) were tuned on; defaults are Home's numbers (`blackLuma 12`, `blackSeconds 0.3`, `frozenDiff 0.35`, `frozenSeconds 1`) and Home passes its own table in `rules`, so there is one table. A shot with `kind: "held_still"` passes the frozen check; a frozen run shorter than `frozenSeconds` is not reported. **Sound:** a shot with a `line` (or `sound: true`) fails when silence (`silencedetect`, -50 dB, 0.5 s) covers 90 percent or more of it; each shot's integrated loudness (`ebur128`) is reported, and a shot 10 LU or more under the median of the other shots of its own kind (spoken, or ambient-only; needs three of a kind) fails as `sound.quiet`. **Copied sound:** every pair of shots with sound is compared at lag zero from each shot's start; a waveform correlation of 0.9 or more fails (`sound.copied`, names both shots). A copy moved by up to 0.3 s is also caught by the loudness shape (10 ms frames, correlation 0.9 or more, only when both shapes vary; the shift is reported in `at_s`); the real first cut of the test film carried shot 1's sound under every shot shifted by 10 to 120 ms. A sound shared by design (one continuous bed) is not what this tests. **Speech:** each spoken shot is heard through the `stt` role (shot window plus 0.15 s each side) and compared word by word with the line (case and punctuation ignored); `speech_tolerance` is 1 minus word edit distance over the longer text. Fails: line not heard or different, heard twice, heard in another shot (names it). With no listening engine installed the speech checks are `skipped` and the verdict is `incomplete`, never `pass`. **Shape:** size, frame rate (0.05), length (default tolerance two frames, at least 0.15 s), streams, channels, and every shot inside the file. Runs on the media lane; no model beyond `stt`; a failure is in the job's own result (`verdict`), not a new status. Live check needs the `stt` models installed and idle GPU. |
| `media.rough_cut` | `{ audience: "adult" \| "minor", shots: [{ id, picture, seconds (to 60), motion? ("zoom in", "zoom out", "pan left", "pan right"; anything else holds still), caption? (1 to 200 characters; the words shown for the whole shot when it has no voiced line, the silent animatic look) }] (1 to 24), lines?: [{ shot_id, line: { speaker, text, language? } }] (the spec's StackClipDialogue; at most one per shot), voices?: [{ speaker, voice_address?, minor? }] }` | `{ file, total_s, shots: [{ id, start_s, end_s }], lines: [{ shot_id, speaker, start_s, length_s, audio, wave? }] }` (`wave`: up to 40 loudness samples from 0 to 1 over the line's audio, the loudest scaled to 1, for the player's small waveform). VF-ROUGHCUT-01: one still per shot at its real length with its motion (the `kenburns` step), each line voiced and laid at its shot's start plus 0.2 s, the shots joined, one file. With no lines it is the silent animatic. Pictures and any voice file are paths inside a declared folder. **Voices:** Home picks the household voice and sends its address per speaker, or none for the household default voice; the Stack renders it and never makes a voice (not from an upload, a clip or film audio), stores no per-character voice record, and takes no model name. **Minors:** when the audience is `minor`, or a speaker is flagged `minor`, only a starter voice this Stack ships (a preset name) or no address is allowed; any address that needs cloning is refused at submit with 422 `clone_refused` before anything is queued (Home also sends no address for a flagged speaker). **Refusals** (422 `bad_input`, plain sentence): a line that names no shot, two lines in one shot, two shots with one name, a line longer than its shot (says to lengthen the shot or shorten the line). The words of a line are shown on screen when the ffmpeg build has the subtitle filter. No render estimate and no memory figure is returned or accepted (the jobs catalog is the estimate source). Logs carry counts and timings only. Request and result mirror commons spec `stack-rough-cut-request` and `stack-rough-cut-result`. |
| `media.fetch` | `{ url (http or https), kind: "video" or "audio" (video), quality: "best" or a ceiling "2160", "1440", "1080", "720", "480", "360" (1080, the household default ceiling; owner ruling 2026-10-17), playlist (false; true for a channel or playlist), archive_key (letters, digits, `.`, `-`, `_`: names this source's download archive so an item is never fetched twice), max_items (1 to 100, newest first), date_after ("YYYYMMDD"), min_duration_s, max_duration_s, cookies_path (a file inside a declared folder; only when the owner configured cookies; refused with `bad_input` for a YouTube link), person_initiated (false), subtitles (true), limit_rate_kbps, output_dir }` | `{ host, output_dir, count, items[{ id, title, uploader, channel, channel_id, duration_s, upload_date (ISO), webpage_url, extractor, ext, description, playlist_title, playlist_index, view_count, path, size_bytes, subtitle_paths[] (.vtt), thumbnail_path }], warnings[], elapsed_ms }`. `count: 0` is a success (everything was already in the archive). A fetch that stopped at `max_items` is a success. Failure codes: `rate_limited`, `login_wall`, `unavailable`, `unsupported`, `network`, `failed`, `media_quiet_mode`, `tool_setup_failed`. |
| `media.transcode` | `{ path, output_dir, output_name (no extension), max_height (never scales up), video: "auto", "encode" or "copy" (auto), audio: "auto" or "encode" (auto), crf (23), preset ("veryfast"), audio_bitrate_k (160) }` | `{ path, size_bytes, container ("mp4"; "m4a" for audio only), video_action ("copy", "encode" or "none"), audio_action, duration_s, width, height, video_codec, audio_codec, elapsed_ms }`. H.264 + AAC + `+faststart`, chapters and tags kept; `auto` copies a stream that is already 8-bit H.264 (within `max_height`) or AAC. `percent` moves with the output time. The output is written as `<name>.mp4.part` and renamed on success; nothing partial is left on failure or cancel. |
| `media.preview` | `{ path, output_dir, thumbnail (true), storyboard (true), clip (true), thumbnail_at_s (10 percent in), thumbnail_width (640), storyboard_columns (10), storyboard_frames (100 at most), storyboard_tile_width (160), clip_start_s (30 percent in), clip_length_s (6), clip_height (360) }` | `{ duration_s, thumbnail{ path, width, height, at_s, from_cover_art, size_bytes }, storyboard{ path, width, height, columns, rows, tile_width, tile_height, interval_s, frames, size_bytes }, clip{ path, start_s, duration_s, height, has_audio: false, size_bytes }, skipped[{ part, reason }], elapsed_ms }`. An audio file gets its cover art as the thumbnail and skips the other two. Frame `n` of the sheet is at `n * interval_s`. |
| `media.edit` | `{ inputs[] (1 to 24 files), ops[] (1 to 12 steps), output: { dir (optional), name (with .mp4, .mov, .webm or .png) } }`. The working clip starts as `inputs[0]`; the ops run in order. `{ op: "upscale", factor?: 2 }` sharpens video 2x with the existing `image-tools` Real-ESRGAN model, then downsamples its 4x image result with Lanczos. Width and height double, rounded to even pixels; frame rate, duration and original audio are preserved, with audio copied. `{ op: "cutout", background: "black"|"white"|"green"|"blur"|"transparent"|"#RRGGBB", subject?: { frame?, box?: [x0,y0,x1,y1], point?: {x,y} }, feather_px?: 0..12 }` tracks a subject through the clip with the optional SAM 2.1 component; `background` is required and `feather_px` defaults to 2. Transparent results must use `.webm`; all other cutouts use `.mp4`. Cutouts are limited to 60 seconds and 1920 pixels wide. Tracking runs about 5.5 fps on MPS, plus compositing, or roughly a minute per 10-second clip when warm. Source audio is retained; audio codecs unsupported by WebM are converted to Opus for transparent results. Clips are limited to 60 seconds, 6 megapixels per input frame and 20 minutes of estimated work for upscale. An input over 10 minutes, unknown step, more than 12 steps or 24 files, or an output that would replace an input is refused with a sentence. | `{ path, size_bytes, container, duration_s, width, height, video_codec, audio_codec, streams[], steps[{ op, action }], elapsed_ms }`. `percent` moves across the steps; cutout reports tracked frames as progress. Output is staged and renamed on success; intermediate files are removed. A `spatial_sound` step adds `files[]` (`{ role: "stereo"|"surround_5_1", name, path, size_bytes, audio_codec, channels }`; `files[0]` is the stereo clip and is also `path`; the 5.1 sibling is written beside it as `<name>-5.1.<ext>`) and `spatial: { applied, reason: null|"no_person"|"no_speech"|"several_people"|"centered"|"already_spatial", note, notes[], segments, sources[], surround, rear_quiet, side_level_db, frames, people_frames, speech_spans }`; `sources` lists what moved (`"speech"`, and for the other sound `"walker"`, `"vehicle"`, `"impact"` or `"side"`); `note` and `notes` are the plain lines to show (`rear_quiet` means the back speakers of the 5.1 file stay near silent because the clip's sound has little width). Failure codes include `bad_input`, `too_long`, `model_missing`, `no_memory`, `cutout_failed`, `no_audio`, `speech_unavailable`, `spatial_failed`, `unreadable`, `failed`, plus path codes. No network is used during editing. |
| `media.companion_clip` | `{ path, output_dir, output_name (optional output subfolder), key: "#00FF00" or "#FF00FF" or "none", kind: "loop" or "oneshot", min_seconds (1 to 10), max_seconds (1 to 10), colours (up to 8 uppercase #RRGGBB values), palette_reference (optional base64-encoded rest-picture image), max_bytes (614400), light_flatten (optional, default false), light_regions (optional), rest_reference (optional), pin_rest (optional, default false), pin_frames (optional, 2 to 16, default 8), phone (optional, default false), crop (optional `{ x, y, size }`, see MAKER-A3 below) }`. `#00FF00` removes green hues; `#FF00FF` removes magenta hues. For each decoded frame, the actual background is estimated from its outer two-pixel border, so muted or drifting green and magenta backgrounds work. Two keying regimes: (1) a key-like border, pure or muted, uses hue keying (a pixel's green over its other channels, or magenta over green) and unmixes against the estimated background, so skin, hair and clothing stay fully opaque and untinted; (2) a non-key-like border falls back to the pure-colour formula. A palette reference matches opaque clip colour statistics toward the rest picture and supplies the colour-distance palette. The four MAKER-A fields are all optional and default off, so a caller that sends none of them gets exactly the earlier result. `light_flatten: true` (after the colour match, on the 480 px tile) measures the mean Lab of four regions away from the lower face and eyes in every frame (hair and forehead left and right, clothes left and right), compares each with frame 0 (the rest pose), smooths the offsets over time (Gaussian, sigma 1.5 frames, both ends pinned to zero), subtracts a smooth bilinear offset field built from the four offsets, and repeats for three closed-loop passes; alpha and face geometry are untouched. `light_regions` is `{ hair_left, hair_right, clothes_left, clothes_right }`, each a box `[x0, y0, x1, y1]` in 480 px tile coordinates; a region left out uses the default (hair boxes cover the top 25 percent of the tile, clothes boxes the bottom 10 percent, each split at the middle; the demo's per-character rows averaged), and each box is further limited to the rest frame's solid silhouette. `rest_reference` is a base64 straight-alpha rest picture, or the word `"palette_reference"` to reuse the palette reference as the rest picture (it is the same picture in the platform's flow; naming it without sending `palette_reference` is a `bad_input`). The loop's first and last frames are compared with it (mean Lab offset over the pixels opaque in both, as the length of the mean offset vector). `phone: true` also writes `clip.phone.h264.mp4`, 320 x 640: the colour half and the matte half are each scaled to 320 x 320 on their own in the YUV domain (so the seam cannot bleed), stacked, and encoded with the same frame count, `max_bytes` limit and BT.709 limited-range tags. One-shots skip up to the first 15 settling frames. A loop keeps up to ten spare frames after its best cycle and crossfades them into the seam, so the last frame is one blend step before the first and playback wraps without a jump; a clip with fewer than two spare frames over the state's minimum length (idle at 3 seconds from a 3 second clip) gets the short fade instead. Source must be mp4, mov or webm, at most 12 seconds and 64 MB. `none` requires alpha in the source. | `{ seconds, frames, fps: 24, width: 480, height: 960, files[{ name, path, bytes }], av1, loop_gap, settle_skipped_frames, colour_match{ applied, strength }, colour_distance?, area_ratio, opaque_share{ min, max }, light_step_before?, light_step_after?, rest_frame_diff?{ first, last }, pinned?{ frames, first_before, last_before, first_after, last_after }, phone?{ width: 320, height: 640 }, ok, reasons[], report_path, elapsed_ms }`. `light_step_before` and `light_step_after` (with `light_flatten`) are the largest absolute Lab difference, over all frames, regions and channels, between a frame's four-region lighting and frame 0's, measured before and on the result; a `lighting` reason is added when `light_step_after` is above 0.9 (a flattened real clay clip measured 0.45). `rest_frame_diff` (with `rest_reference`) adds a `rest_boundary` reason when `first` or `last` is above 1.0 Lab (the demo's published clips sit within 0.7 of their rest frame because it pins both ends to that frame; this op does not pin unless `pin_rest` is set, so a raw generated clip whose first frame is not the rest pose reports it and fails until it is made again or pinned upstream). Writes `clip.h264.mp4`, optional `clip.av1.mp4`, optional `clip.phone.h264.mp4`, `still.png` (straight-alpha RGBA), and `report.json`. H.264 and AV1 are silent, yuv420p, fast-start MP4 files, each limited by `max_bytes`; AV1 is omitted when `libsvtav1` is unavailable. Both encode and tag BT.709 colour (matrix, primaries and transfer), with limited-range YUV. (Until 2026-11-10 ffmpeg 8 dropped the primaries and transfer tags because the filter graph's frames carry none; a `setparams` step at the end of the graph now sets all four.) The video is a 480 x 960 frame: the top 480 rows are RGB premultiplied by alpha, and the bottom 480 rows are the alpha matte in greyscale. Home's player un-premultiplies the top half in a shader. Quality limits are first guesses for the key-colour bench. Failure codes: `no_alpha`, `too_short`, `too_large`, `unreadable`, `bad_input`. The colour half gets a light unsharp pass (5x5, luma amount 0.9) after the premultiply, because the video model smooths fine skin and fabric detail. || `media.companion_clip` | `{ path, output_dir, output_name (optional output subfolder), key: "#00FF00" or "#FF00FF" or "none", kind: "loop" or "oneshot", min_seconds (1 to 10), max_seconds (1 to 10), colours (up to 8 uppercase #RRGGBB values), palette_reference (optional base64-encoded rest-picture image), max_bytes (614400), light_flatten (optional, default false), light_regions (optional), rest_reference (optional), pin_rest (optional, default false), pin_frames (optional, 2 to 16, default 8), phone (optional, default false) }`. `#00FF00` removes green hues; `#FF00FF` removes magenta hues. For each decoded frame, the actual background is estimated from its outer two-pixel border, so muted or drifting green and magenta backgrounds work. Two keying regimes: (1) a key-like border, pure or muted, uses hue keying (a pixel's green over its other channels, or magenta over green) and unmixes against the estimated background, so skin, hair and clothing stay fully opaque and untinted; (2) a non-key-like border falls back to the pure-colour formula. A palette reference matches opaque clip colour statistics toward the rest picture and supplies the colour-distance palette. The four MAKER-A fields are all optional and default off, so a caller that sends none of them gets exactly the earlier result. `light_flatten: true` (after the colour match, on the 480 px tile) measures the mean Lab of four regions away from the lower face and eyes in every frame (hair and forehead left and right, clothes left and right), compares each with frame 0 (the rest pose), smooths the offsets over time (Gaussian, sigma 1.5 frames, both ends pinned to zero), subtracts a smooth bilinear offset field built from the four offsets, and repeats for three closed-loop passes; alpha and face geometry are untouched. `light_regions` is `{ hair_left, hair_right, clothes_left, clothes_right }`, each a box `[x0, y0, x1, y1]` in 480 px tile coordinates; a region left out uses the default (hair boxes cover the top 25 percent of the tile, clothes boxes the bottom 10 percent, each split at the middle; the demo's per-character rows averaged), and each box is further limited to the rest frame's solid silhouette. `rest_reference` is a base64 straight-alpha rest picture, or the word `"palette_reference"` to reuse the palette reference as the rest picture (it is the same picture in the platform's flow; naming it without sending `palette_reference` is a `bad_input`). The loop's first and last frames are compared with it (mean Lab offset over the pixels opaque in both, as the length of the mean offset vector). `phone: true` also writes `clip.phone.h264.mp4`, 320 x 640: the colour half and the matte half are each scaled to 320 x 320 on their own in the YUV domain (so the seam cannot bleed), stacked, and encoded with the same frame count, `max_bytes` limit and BT.709 limited-range tags. One-shots skip up to the first 15 settling frames. A loop keeps up to ten spare frames after its best cycle and crossfades them into the seam, so the last frame is one blend step before the first and playback wraps without a jump; a clip with fewer than two spare frames over the state's minimum length (idle at 3 seconds from a 3 second clip) gets the short fade instead. Source must be mp4, mov or webm, at most 12 seconds and 64 MB. `none` requires alpha in the source. | `{ seconds, frames, fps: 24, width: 480, height: 960, files[{ name, path, bytes }], av1, loop_gap, settle_skipped_frames, colour_match{ applied, strength }, colour_distance?, area_ratio, opaque_share{ min, max }, light_step_before?, light_step_after?, rest_frame_diff?{ first, last }, pinned?{ frames, first_before, last_before, first_after, last_after }, phone?{ width: 320, height: 640 }, ok, reasons[], report_path, elapsed_ms }`. `light_step_before` and `light_step_after` (with `light_flatten`) are the largest absolute Lab difference, over all frames, regions and channels, between a frame's four-region lighting and frame 0's, measured before and on the result; a `lighting` reason is added when `light_step_after` is above 0.9 (a flattened real clay clip measured 0.45). `rest_frame_diff` (with `rest_reference`) adds a `rest_boundary` reason when `first` or `last` is above 1.0 Lab (the demo's published clips sit within 0.7 of their rest frame because it pins both ends to that frame; this op does not pin unless `pin_rest` is set, so a raw generated clip whose first frame is not the rest pose reports it and fails until it is made again or pinned upstream). Writes `clip.h264.mp4`, optional `clip.av1.mp4`, optional `clip.phone.h264.mp4`, `still.png` (straight-alpha RGBA), and `report.json`. H.264 and AV1 are silent, yuv420p, fast-start MP4 files, each limited by `max_bytes`; AV1 is omitted when `libsvtav1` is unavailable. Both encode and tag BT.709 colour (matrix, primaries and transfer), with limited-range YUV. (Until 2026-11-10 ffmpeg 8 dropped the primaries and transfer tags because the filter graph's frames carry none; a `setparams` step at the end of the graph now sets all four.) The video is a 480 x 960 frame: the top 480 rows are RGB premultiplied by alpha, and the bottom 480 rows are the alpha matte in greyscale. Home's player un-premultiplies the top half in a shader. Quality limits are first guesses for the key-colour bench. Failure codes: `no_alpha`, `too_short`, `too_large`, `unreadable`, `bad_input`. The colour half gets a light unsharp pass (5x5, luma amount 0.9) after the premultiply, because the video model smooths fine skin and fabric detail. | **MAKER-A2 `pin_rest`**: needs `rest_reference` as an image (not `"palette_reference"`, else `bad_input`). The rest picture is cut to the clip's own tile (same frame geometry and crop), then the faded difference `rest - first frame` (and `rest - last frame` at the other end) is added to the first and last `pin_frames` frames in premultiplied RGBA with a smoothstep weight on colour and alpha, so both end frames equal the rest tile and the interior motion is kept (no whole-frame cross-fade). `pinned` in the report gives the Lab differences before and after. **MAKER-A3 `crop` (shared pack frame)**: optional `{ x, y, size }`, whole numbers in the SOURCE clip's own pixels (size at least 64, the square fully inside the clip, else `bad_input` in words before any frame is decoded). When given it replaces the clip's own matte-box crop for the colour tile, the matte, the phone twin and the framed rest of `pin_rest`, so every clip of one character shares one frame. The decoded frames are the source scaled to 480 high, so the square is scaled by 480 / source height for the cut (a 480-high source is used as is). The report echoes `crop` (the input as sent, or, when none was sent, the crop the clip chose, converted to source pixels), `crop_frame` (the cut in 480-high frame pixels) and `crop_given`. Absent, behaviour is unchanged.
| `media.companion_track` | `{ rest (the rest picture, PNG with alpha, up to 32 MB), frames_dir (a folder of PNG frames) or clip (mp4, mov or webm, up to 64 MB; exactly one of the two), output_dir, output_name (optional subfolder), scale_clamp, confidence, box [x0,y0,x1,y1], hole [x0,y0,x1,y1], clip_stacked (optional, with clip) }` | `{ output_dir, track_path (`track.json`: `{ m[[a,b,tx,c,d,ty]], res[], cc[], low[], frames }`), report_path, ok, reasons[], frames, low[], elapsed_ms, ms }`. Runs the internal `clip_track` op. A clip is cut into PNG frames first (at most 301, so the tracker refuses a longer clip in words). `ok` is false when any frame tracked under the confidence. **MAKER-A3 `clip_stacked`** (optional boolean, default false, needs `clip`): the clip is a finished stacked-alpha clip (480x960, colour on top, matte below); each frame is cut to its top square (`crop=iw:iw:0:0`, 480x480) before tracking, so the rest picture is sent at 480x480. Without it a frame whose size differs from the rest picture is still refused with `size_mismatch`. |
| `media.companion_shapes` | `{ rest, frames_dir (folder with a `calm` and/or `shout` subfolder of letter frames B.png to H.png), landmarks (the `shapes_bake` landmarks object, up to 2 MB; photo path only), path (`photo`, the default, or `stylised`), mouth_box ([x, y, w, h] in picture pixels, stylised path), face_height_px (stylised path), stylised tuning (flow_sigma, amp, prepull, fg_erode, fg_sigma, feather, chin_fade, alpha_radii, key_green, dark_fraction), sets (["calm","shout"]), region, tile, flow_scale, sharp_amt, grain, taper, chin_limit_px, output_dir, output_name }` | `{ output_dir, report_path, ok, reasons[], shapes_dir (`<output_dir>/shapes`, holding `<set>/{atlas.png, weight.png, samples.png, rest.png, flow.bin, meta.json}` and the baker's `report.json`), report (the `shapes_bake` report), elapsed_ms, ms }`. Runs the internal `shapes_bake` op. |
| `media.companion_emotion` | `{ rest, landmarks ({ leftEye, rightEye }), poses ({ angry, excited, alarmed, sad: [one or two pose pictures] }, at most 8 pictures), kinds, strength (0.2 to 1), calibrate, output_dir, output_name }` | `{ output_dir, report_path, ok, reasons[] (per-kind, prefixed with the kind), emotion_dir (`<output_dir>/emotion`: `<kind>.flow.bin`, `<kind>.png`, `meta.json`, `report.json`), report (the `emotion_bake` data), elapsed_ms, ms }`. Runs the internal `emotion_bake` op. |
| `media.companion_pack` | `{ rest, staging (folder with clips/, mouth/, emotion/ and optionally head/ and eyes/, as the other kinds write them; without head/ or eyes/ the pack omits those keys), descriptor ({ id, name, provenance, tile?, life?, mouth: { anchor }, states? }, up to 200 KB), output_dir, output_name }` | `{ output_dir, report_path, ok, reasons[], pack_dir (`<output_dir>/pack`, replaced if it exists), pack { id, desktopBytes, phoneBytes, budgetBytes, files, lossyChecks }, elapsed_ms, ms }`. Runs the internal `pack_assemble` op. |
| `media.setup` | `{}` | `{ tools{ ffmpeg, ffprobe, "yt-dlp" } (paths), elapsed_ms }`. Downloads and checks all three tools now. |

**Companion maker kinds (MAKER-H).** The four `media.companion_*` kinds above run on the same idle lane as the other media kinds (one at a time, a 20 minute deadline each, a cancelled job stops the image-tools worker) and share these rules. Every input path must be inside a declared read folder or the job folders (`path_outside_roots`, `path_invalid` for a `..`, `path_not_found`), and `output_dir` inside a declared write folder; each is refused with 422 before the queue. Unknown fields are refused. Caps: the rest and pose pictures 32 MB each, a clip 64 MB, a frames or staging folder 400 files, landmarks 2 MB, the descriptor 200 KB. Without `output_dir` a job writes into its own job folder, which Home releases. A job whose output folder already holds a `report.json`, or whose `shapes`, `emotion` or `pack` subfolder has files, is refused. The worker's own refusals that a person can fix (`frames_required`, `landmarks_required`, `pose_missing`, `size_mismatch`, `staging_incomplete`, `over_budget`, `bad_params`) finish the job as `done` with `ok: false`, `reasons` and `code` in the result and in `report.json`; a missing engine, a memory shortage or a crash fails the job. `percent` is 0 while the files are checked, 5 while the worker runs and 100 when the files are written. The ops themselves stay internal: they have no route and are not accepted on the picture upload route.

**`media.edit` batch 3 operations.** These are additive entries in `ops[]`; each step works on the current clip.

| Operation | Fields and behavior |
|---|---|
| `speed_ramp` | `{ from_factor, to_factor, at_s, over_s }`; factors are 0.25 to 4, `over_s` is 0.3 to 10 seconds. Picture and sound change speed together. |
| `reverse` | `{}`; reverses picture and sound for clips up to 60 seconds. |
| `freeze` | `{ at_s, hold_s }`; holds the selected frame for 0.5 to 5 seconds and inserts silence during the hold. |
| `loop` | `{ times }`; repeats picture and sound 2 to 6 times. The result must fit within 10 minutes. |
| `kenburns` | `{ zoom_from, zoom_to, pan, duration_s? }`; zoom is 1 to 2 and pan is `none`, `left`, `right`, `up` or `down`. A PNG or JPEG may be the first input; it makes a silent stereo clip at 24 fps, 1280x720, 5 seconds by default. |
| `fps_boost` | `{ fps }`; interpolates picture to 30, 48 or 60 fps, copies sound, and accepts clips up to 30 seconds. |
| `flip` | `{ direction }`; direction is `horizontal` or `vertical`. Sound is copied. |
| `rotate` | `{ degrees }`; degrees is 90, 180 or 270. Sound is copied. |
| `sharpen` | `{ amount }`; amount is 0 to 1.5. 1 is strong; above 1 up to 1.5 is Sharpen+ (it sharpens edges and cannot recover missing detail). Sound is copied. |
| `denoise` | `{ amount, deblock? }`; amount is 0 to 1. `deblock: true` (default false) smooths compression blocks before the denoise. Sound is copied. |
| `ripple` | `{ amount }`; amount is 0 to 1. A gentle whole-frame water-like wobble (about 1% of the height at 1); a look, not simulated water. Sound is copied. |
| `spatial_sound` | `{ surround?: boolean, side?: "left"|"right" }` (SPATIAL-02/03/07). Moves the clip's own dialog toward the side of the screen where the speaker stands while he talks (stereo, always), and with `surround: true` also writes a 5.1 E-AC-3 file. Needs a picture and a sound track. The positions are found inside the job and are never part of the request: frames are sampled 4 a second and go to the Look person detector (one batch entry on the existing worker, no second model), speech spans come from the Stack's Silero detector, position is the box centre as -1 (left) to +1 (right), smoothed (median of 5, at most 0.6 a second, held 1.5 s without a person then glided to the middle). One visible person is placed; two or more people in view centre the dialog (no motion tie-break). Frames and audio are read from a private folder that is deleted before the step ends; nothing is logged but counts. The picture is copied byte for byte (`-c:v copy`), container metadata is kept, `-shortest` is never used. Stereo is AAC 192k; 5.1 is E-AC-3 384k (FL, FR, FC, LFE, BL, BR; the rear is the clip's own side signal, delayed 10 ms and low-passed at 7 kHz, never invented). SPATIAL-07 adds the other sound of the clip (footsteps, a train, a knock), put where its visible source is, and only when the clip's own audio did not already do it. Gate first, on the audio (16 kHz stereo read into a private folder): left-right correlation 0.98 or more with a balance that is not already off to one side is dual mono and may be panned; correlation under 0.98 with a per-0.5 s balance range of 0.5 or more (or a dual-mono clip that already sits to one side) is already spatial and is left alone; anything in between is left alone. A clip left alone for that reason returns `applied: false, reason: "already_spatial"` and the line "This clip's sound already moves with the picture, so it is unchanged."; a requested 5.1 file is still made from the unchanged audio. The speech lines above keep their behaviour, including music-heavy clips at correlation 0.7, and are skipped only when the native balance ranges by 0.5 or more and correlates (Pearson 0.6 or more) with the person track. Position sources, all from the picture: a person who travels across the frame (the box centre, found by the pass above); a train, car, bus, truck or boat (Look with the `all` vocabulary through the same `lookFrames` entry, the LEADING box edge in the direction of travel, since a box wider than the frame has a flat centre; several of one class in a frame is doubt); a fixed impact such as a knock (the column centroid of frame differences around the strongest motion, read at each energy onset, +10 dB in 30 ms; skipped when the camera moves, when nothing moves near the onset, or when two separate regions are alike). Music, a source nobody can see, and doubt stay centred; speech spans are excluded from the effects pan. `side` is an override only: the sound of the clip goes 0.6 to that side (at each onset when there are onsets, else the whole clip outside speech), still behind the gate. At most 64 knots; no new model, no network, CPU only; frames and the grey pictures are deleted before the step ends. The step may appear once. `surround: true` must be the last step and the output must be `.mp4` or `.mov`, else the job is refused at submit with 422 and "Make the 5.1 file as the last step of the edit." (or the container line). A clip with no sound fails with code `no_audio` and "This clip has no sound, so there is nothing to place. Make or add sound first." A cartoon, a scene with nobody in it, a clip nobody speaks in, several people or a speaker in the middle is not a failure: the job is done, the stereo sound is copied unchanged, and the result says why (see `spatial` below). The 5.1 file is still made when asked. Failure codes: `no_audio`, `bad_input` (no picture), `model_missing` (Look not installed: "Spatial sound needs the Look part. An admin can install it in Settings, Models and storage, then try again."), `no_memory`, `speech_unavailable` (the speech part is not running), `spatial_failed`. |
| `pip` | `{ input, corner, size, margin }`; `input` names a later file, corner is `top_left`, `top_right`, `bottom_left` or `bottom_right`, size is 0.15 to 0.5 of frame width, and margin is 0 to 0.1. The second clip's sound is ignored. |

**Quiet mode.** The limiter keys a site by its registrable host (`www.`, `m.` and other subdomains share a key; `media.example.co.uk` is `example.co.uk`).
Four failures in a row that mean the site is pushing back (a 429, a sign-in wall) put it in quiet mode for 30 minutes; a removed video, an unsupported
link or a network error never counts. While a site rests, a `media.fetch` without `person_initiated: true` is refused at submit with 503
`media_quiet_mode` (the sentence names the site and when it ends); one with `person_initiated: true` still runs, and a success ends quiet mode early.
Background requests to one site are also spaced at least 5 seconds apart, and yt-dlp pauses 3 to 8 seconds between files. The state survives a Stack
restart. `GET /stack/v1/media` lists the resting sites so Home can skip a poll without asking.

**State.** `GET /stack/v1/media` returns `{ media: { supported, platform, tools[{ name, installed, version, licence, source }], kinds[], lane{ name,
cap, queued, running_job, deadlines_minutes }, quiet_hosts[{ host, until, failures }], quiet_policy{ failures, minutes }, roots{ read, write } } }`.

**Tools and licences.** ffmpeg and ffprobe 8.1.3 come from one pinned archive per platform of jellyfin-ffmpeg 8.1.3-1 (GitHub release, sha256 and size
pinned; GPL-3.0-or-later build with libx264 and no nonfree parts; the Stack only runs them and ships no copy). Why this source: the other static macOS
builds are either `--enable-nonfree` (eugeneware/ffmpeg-static, which no licence lets anyone redistribute) or on a second download host that the privacy
page would have to name. yt-dlp 2026.8.19 is a hashed PyPI requirements file (Unlicense, with its default extras) synced into a uv environment, the
recipe of the image tools. The licence record is in `backend/src/media/pins.ts` and `docs/components.md`. `STACK_MEDIA_FFMPEG`, `STACK_MEDIA_FFPROBE`
and `STACK_MEDIA_YTDLP` point at programs an operator already has. No request is ever made to a video service by the Stack itself or by its tests
(RULES.md V1): the tests fetch a localhost fixture with yt-dlp's generic extractor.

## Reduced chat while a Max job runs (TIER-REDUCED-ROUTE)

Home puts chat on the smaller model (qwen3-4b class) so a Max job fits, and brings it back after.

- `POST /stack/v1/tiers/reduced` with `{ "on": boolean }`. 200 `{ ok: true, swap_ms, reduced }` (asking for the state chat is already in is 200 with `swap_ms` 0). 202 `{ ok: false, waiting: true, reduced }` when a chat turn is in flight: nothing changed, ask again after the turn. 409 or 503 `{ ok: false, reason, reduced }` with a plain sentence (409: coding mode, a change already running, the smaller model missing; 503: the swap failed and chat is back on its previous model).
- `GET /stack/v1/memory` has `reduced_chat: boolean`, the Stack's own state, for Home's notice.
- Home renews by repeating `{ "on": true }`. With no renewal for 30 minutes (`STACK_REDUCED_CHAT_CAP_MS`) the Stack leaves Reduced by itself, and retries every 15 s while a chat turn blocks it, so a crashed Home never leaves chat stuck on the small model.

## Chat and voice win over heavy jobs (ISOLATION-01)

The Stack sees every chat, transcription and speech request itself, so it keeps a heavy job from slowing them without any header or call from Home.

- **Interactive** means a request on `chat`, `coding`, `vision`, `router` (`/v1/chat/completions`), `stt` (`/v1/audio/transcriptions`, and each transcript event on the speech session websocket) or `tts` (`/v1/audio/speech`). The memory judge, embeddings, rerank and token counts are background and never pause anything.
- While one is in flight, plus a 4 s tail after the last one ends, the worker that is running a job (picture, video, music, image tools) is stopped with SIGSTOP and then continued with SIGCONT. It keeps its memory and loses no work; a streamed reply counts until its last byte is read or the client leaves.
- Only a worker the Stack itself started and attached for a running job can be stopped, never the Stack, never an engine behind a role. The one exception is the coding engine (CODE-STACK-01 S3b, `stack.engines.coding.yield_to_chat`, default on): while a coding request is in flight it is stopped for every interactive request but coding's own, for at most 120 s at a time (`STACK_ISOLATION_CODING_MAX_PAUSE_MS`), then runs 60 s before it can be stopped again. Every way out continues it first: the job ending, a cancel, the memory watchdog's cancel, the Stack stopping or exiting, a worker dying. One pause lasts at most 10 minutes, then it is continued by force (log `isolation.resume_forced`) and runs for 60 s before it can be stopped again. The pids of stopped workers are kept in `isolation-paused.json` in the data directory so a Stack that was killed while a worker was stopped continues it at its next start.
- The job deadline and the progress estimate do not count the paused time. The job stays `running`; its `status` is `paused: chat` on `GET /stack/v1/jobs/{id}`, and the status routes of the picture, video and music jobs say `stage_label` "Paused while chat is working" with `eta_seconds` null (music: `stage` "paused"). The estimate carries on at the resume. While frozen, `GET /stack/v1/jobs/{id}` also carries `paused_for` (`chat`, `vision` or `voice`: the kind of request that stopped it) and `paused_since` (ISO time) beside `job`, and the `job.progress` event carries the same two fields; both are absent when the job is not frozen (additive).
- The exemptions: the image tools' `remove_background` (a 0.2 to 0.3 s cut-out) and `face_landmarks` (about 0.1 s) are never frozen and never held in line for a chat, picture-question or voice request, because a person waits on it. Every other image operation (erase, upscale, resize, depth, generation, edit) yields exactly as above.
- Log lines (JSON, `stack.log`): `isolation.paused` and `isolation.resumed` with job, role and paused seconds, `isolation.resume_forced`. `GET /stack/v1/memory` has an `isolation` object: `paused_now`, `interactive_in_flight`, `pauses`, `resumes`, `forced_resumes`, `paused_seconds`.
- `STACK_ISOLATION=off` in the Stack's environment turns the pause off (for measuring); `STACK_ISOLATION_TAIL_MS`, `STACK_ISOLATION_MAX_PAUSE_MS` and `STACK_ISOLATION_FORCED_RUN_MS` tune it.

## Call times: one local record per call (CALLTIME-LOG-01)

The Stack writes one line per call it serves, so a slow step can be split into waiting, frozen and working seconds. It covers every job (`job.progress` kinds: pictures, video, music, image tools, installs), every request that goes through the isolation gate (`chat`, `coding`, `vision`, `router`, `stt`, `tts`) and a worker with no job of its own (talking head).

- **Where:** `calltimes/YYYY-MM-DD.jsonl` in the Stack's data directory. Local only, never sent anywhere. Files older than 7 days are deleted at startup and once a day. A folder that cannot be written drops the record and never fails the call.
- **Record:** `{"at":"2026-12-24T10:00:00.000Z","operation":"image.generate","role":"image","wall_s":12.4,"queue_s":1.1,"frozen_s":3.2,"outcome":"ok"}`. `wall_s` runs from submit (or request) to the end, `queue_s` is the wait before work began, `frozen_s` is the time stopped by the gate; working time is wall minus queue minus frozen. `outcome` is `ok`, `error` or `cancelled`. For a request, `operation` is `request` and `role` names the kind.
- **Privacy:** these seven keys and nothing else. Names must look like a code-defined name (at most 40 letters, digits, dots, dashes or underscores), otherwise they are written as `other`. No picture, prompt, file name, person name, header or token ever reaches a record (`tests/callTimes.test.ts` scans every record a run wrote).
- **Read it:** `bun scripts/calltimes.ts --from 2026-12-20 --to 2026-12-24` prints count, median and p95 of wall, queue and frozen seconds per operation and role (`--dir` for another folder, `--json` for machines).

## Video generation (VIDEO-GEN-01 to 03)

Wan2.2 TI2V-5B with FastWan's 3-step distillation, run by mlx-video on the Apple GPU (a Mac with 128 GB: tier `p128` only, because a clip peaks at 44.1 GB beside the roughly 28 GB resident on a 64 GB Mac and every clip there would be refused with `no_memory`;
`p16`, `p32` and `p64` answer 503 `not_available_on_this_computer`). Text to video and picture to video, 24 fps, no sound. A 5 s clip
(121 frames) at 832 x 480 takes about two and a half minutes and peaks at 44.1 GB, so a clip holds one pinned governor admission of that size
and chat is never evicted for it; a Mac that cannot hold the clip beside what is resident answers 503 `no_memory` at once. Design and the
measurements: Home `docs/design/video-generation-2026-10-17.md`.

**Video models.** `model` on `POST /v1/videos/generations` is `video` or `quick` (the default, Wan, silent up to 5 s), `ltx25-q8` (LTX-2.5 Standard and Boost), or `ltx25-max` (LTX-2.5 Max). A model id names it too. The retired `detailed` value and LTX-2.3 model id answer 422 `retired_model`: use `ltx25-q8` or `ltx25-max`. Other unknown names answer 422 `unknown_model`; an uninstalled supported model answers 503 `not_installed`. Results carry `quality` and `audio`. `GET /stack/v1/video` retains `qualities.detailed` as a deprecated compatibility object with `installed: false`, `available: false`, and a retirement reason. The Stack no longer catalogs or plans the old component. If it remains on a machine, it is absent from Components and TIDY-01 offers its model folder as an orphan after the grace period; an admin can also remove it from the component list. Video LoRA records retain `ltx-2.3` as a recognized legacy base, but uploads or edits declaring it answer 422 `wrong_base_model` with “That style was made for a retired video model.” New LTX styles must declare `ltx-2.5`; Wan Quick styles remain unchanged.

**Video operation rows (VF-CAPS-01, additive).** One contract, `backend/src/video/caps.ts`, drives discovery, request checks and the numbers in the pack JSON. The `clip`, `clip_from_sheet` and `swap` entries of `GET /stack/v1/jobs/catalog` carry `operations`: one row per operation and level (`clip_text`, `clip_start_picture`, `clip_start_end_pictures`, `clip_sheet`, `clip_references`, `extend`, `retake`, `swap`, `enhance`) with the inputs it takes, its seconds, its sizes, what sound it makes or keeps and what must be installed. A row's `available` is the contract's own answer AND the part turned on and ready AND the level fitting in memory; a row that is off carries one plain `unavailable_reason` (an adult catalog only). `clip_sheet` is off through the generic door (use `POST /v1/videos/ingredients`), and `clip_references` and `enhance` are off because nothing installed does them. The catalog's `limits` and `capabilities.end_picture` and `sound` for those jobs are derived from the rows, and a test holds the pack JSON equal to that derivation. `POST /v1/videos/generations` checks each request against the row of the operation it asks for: MiniMax H3 takes a first and a last picture and makes 4 to 5 second clips at 864x480 or 480x864, and a length outside that answers 422 `bad_seconds` (it used to lift 1 to 3 seconds to 4 and cap at 10). An input a model does not take answers 422 `reference_unsupported` and names the control. `GET /stack/v1/video` keeps every field it had; its numbers now come from the rows.

**Picture start and end on LTX-2.5 (VIDEO-INPUTS-01).** `POST /v1/videos/generations` with `model` `ltx25-q8` (Standard and Boost sizes) or `ltx25-max` takes the same `image` field
as Quick (base64 or a data: URL; PNG, JPEG or WebP; at most 20 MB) and an additive `end_image` (same encoding and limits). `image` is the first frame: the Stack's ffmpeg
fits it to the clip's true size (scale to fill, centre crop, never stretched, orientation applied, metadata dropped) and the worker gives it to the runtime as image conditioning at
frame 0, replacing the first latent. `end_image` guides the last frame (frame index `frames - 1`) and needs `image`: `end_image` alone is 422 `bad_image`; Quick answers 422 `reference_unsupported` to `end_image`. A picture that is not valid base64 or not a PNG, JPEG or WebP is 422 `bad_image` (the message names the last picture when that is the bad one),
over 20 MB is 413 `too_large`, a size or length outside the measured table is still 422 `bad_size` or `bad_seconds`. Both runtimes take images:
the 0.18.0 runtime (Max) through `ImageConditioningInput.at` and `.guide`, the pinned fork (Standard and Boost) through the `(path, frame_idx, strength)` tuple of `ltx_pipelines_mlx.utils.args`;
the worker refuses a runtime whose `generate_and_save` has no `images` argument instead of making the clip from words. `GET /stack/v1/video` reports `image_to_video: true` and the new
`end_image: true` on `qualities.ltx25` and `qualities.ltx25max` (false on Quick). The result's `mode` is `image-to-video`. The Stack keeps no copy: the files are deleted when the job ends.
The caller (Home) owns the age and surface gate; the Stack does not judge where a picture came from.

**Memory of a clip that starts from a picture (VIDEO-PICTURE-ADMIT-01).** The picture encoder (the VAE encoder) and the picture's latent add to the footprint, so admission asks for the
figure of a clip with a start picture when the request carries `image` (an end picture changed no figure by more than 0.8 GB, so one figure covers both). Measured 2026-11-02 on the M5 Max (128 GB),
the Stack's own worker under `/usr/bin/time -l`, seed 7, one clip per measurement, OS footprint in GB (words only, start picture, start and end picture):
Standard 512x256 10 s 39.4, 39.7, 39.7 (admitted 39.7); Standard 512x256 5 s 25.3, 26.3, 27.1 (admitted 27.1); Boost 640x320 5 s 32.4, 32.1, 32.3 (admitted 32.4, the words-only figure, never lower); Boost 768x448 5 s 45.8, 45.6, 45.6 (admitted 45.8, the
words-only figure, never lower); Max 1024x576 10 s 47.4 in the worker (48.6 in the table), 56.5, 57.0, and 58.6 in the bench CLI (admitted 58.6 plus 5 percent, 61.5). Max stays under the 64 GB per-clip cap.
`GET /stack/v1/video` reports them beside the words-only figures: `peak_gb_picture` and `short_peak_gb_picture` on every `qualities.ltx25.profiles` row (the 5 s Standard figure is the short one), and
`peak_gb_picture`, `admit_gb_picture` (61.5) and `short_peak_gb_picture` (null) on the `qualities.ltx25max.profiles` row. The progress estimate of a clip from a picture is kept apart from the words-only
history of the same size, so a picture clip's ETA learns from picture clips (they ran 20 to 30 percent longer at Max: 206 s words only, 248 s with a start picture, 267 s with both).

**LoRAs on LTX-2.5 (VIDEO-LORA-05).** `loras: [{ id, strength? }]` on `POST /v1/videos/generations` now works with `model` `ltx25-max` (the ids come from `GET /stack/v1/video/loras`;
`strength` 0 to 2, the record's default when left out; at most 2 per clip, 422 `too_many_loras`) and is still 422 `lora_unsupported` on `ltx25-q8` (Standard and Boost) until a LoRA clip is measured there:
the pinned fork (0.14.15, commit 5795228) has the runtime's `_pending_loras` hook and its fusing code but no unfused mode, and its fusing writes float32 scales and biases (checked on a toy q8 layer;
0.18.0 keeps bfloat16), so what a Standard or Boost LoRA costs in seconds and memory is unmeasured. Read `qualities.ltx25.loras` and `qualities.ltx25max.loras` on `GET /stack/v1/video`:
`{ supported, max, max_strength, mode: "fused" | "unfused", admit_factor (0 fused, 1.1 unfused), runtime, base_models: ["ltx-2.5"], reason }`, plus `negative_prompt: "none"` on both (the distilled path has no
guidance, so a negative prompt is accepted and ignored; Home sends negative text only to a profile that says `nag`, none does yet). Offer a LoRA only where `supported` is true.
*Base.* An LTX-2.5 file must declare `base_model: ltx-2.5` on `POST /stack/v1/video/loras`. An LTX file without a declared base is refused because its version cannot be read from the tensors. The legacy enum `ltx-2.3` remains readable for old manifests, but new uploads, installs and edits using it answer 422 `wrong_base_model` with “That style was made for a retired video model.” The raised file cap is 4 GB (413 `too_large`).
*LTX-2.3 styles on a 2.5 clip (LTXD-18B, supersedes the old refusal).* A record whose `base_model` is `ltx-2.3` (LTXD-23: new uploads, installs and base edits to `ltx-2.3` are accepted for LoRAs; the 2.3 video model itself stays retired, `retired_model`. A new 2.3 record enters with `tested_on_25: null`, and any base change clears the mark) is no longer refused on an LTX-2.5 clip. A bench clip showed one 2.3 file (Claymation) changing a 2.5 Max clip cleanly and another (googlyeyes) doing nothing, so the Stack keeps the result on the record. Fields on every LoRA record (`GET /stack/v1/video/loras`): `tested_on_25` is `"tested"`, `"no_effect"` or `null` (only a 2.3 record has a value; set or cleared with `PATCH /stack/v1/video/loras/{id}` `{ "tested_on_25": ... }`, 422 `bad_mark` on a 2.5 or Wan record or another value) and `untested_on_25` is true for a 2.3 record with no result (derived, never stored). A clip naming a 2.3 style: untested runs with a warning; `tested` runs with a lighter warning; `no_effect` is refused 422 `lora_no_effect` ("... changed nothing in a test clip on LTX 2.5, so it was not used. Pick a style made for LTX 2.5."). The 200 and 202 reply of `POST /v1/videos/generations` then carries `lora_warnings: [{ id, code: "untested_on_25" | "tested_on_25", message }]`. Home offers a 2.3 style by default only when `tested_on_25 === "tested"`. Wan styles, a 2.5 style on a 2.3 or Wan clip, unknown bases and an `ss_ltx_version` that contradicts the declared base keep today's 422 `wrong_base_model`; an LTX file with no declared base and no `ss_ltx_version` answers 422 `wrong_base_model` "Say whether this LTX style was made for LTX 2.5 or LTX 2.3."

*Marking a 2.3 style after a bench clip (admin, one call per file).* Make one test clip on LTX 2.5 with the style, then record the result. Replace `<id>` with the record id from `GET /stack/v1/video/loras` and `<stack>` with the Stack address:

```
curl -X PATCH <stack>/stack/v1/video/loras/<id> -H "content-type: application/json" -d '{"tested_on_25":"tested"}'
curl -X PATCH <stack>/stack/v1/video/loras/<id> -H "content-type: application/json" -d '{"tested_on_25":"no_effect"}'
curl -X PATCH <stack>/stack/v1/video/loras/<id> -H "content-type: application/json" -d '{"tested_on_25":null}'
```

`tested` lets Home offer the style by default; `no_effect` makes a 2.5 clip naming it answer 422 `lora_no_effect`; `null` clears the mark. A 2.5 or Wan record answers 422 `bad_mark`.
*Refused before a job exists.* The runtime ignores every tensor it cannot map without an error (a kohya file, `lora_down` and `lora_up`, loads and changes nothing; measured 2026-11-02), so the Stack reads the header
itself: a file with no ComfyUI-style `diffusion_model...lora_A.weight` and `lora_B.weight` pair is 422 `lora_keys_unsupported` (at import for an `ltx-2.5` file, again at request time, and in the worker), the message says to use a
copy saved for ComfyUI or diffusers; with the pack installed the file is also matched against the pack's own transformer (names after the runtime's rename table, and the in and out sizes, q8 and bf16 packs): no matching layer is
`lora_keys_unsupported`, some layers of the wrong size is `wrong_base_model`. A file made for another base, an unknown id, a duplicate, and an adult-only file on a request whose `audience` is not `adult` (`lora_not_allowed`) are refused as before.
*How it runs.* The worker hands `[(path, strength)]` to the runtime as `pipe._pending_loras` (what `generate --lora PATH STRENGTH` does) and sets `LTX2_LORA_MODE` before it builds the pipeline (0.18.0 reads it at construction).
Max is fused (bf16: no extra memory, no requantization; measured +0 GB and a few seconds). The q8 profiles prefer unfused (bench: +0.6 s and +0.76 GB for a 0.34 GB file, against +18 s fused) but only 0.18.0 has it, so they would run fused.
Admission adds file bytes x 1.1 when unfused and nothing when fused (`admit_factor`). A changed LoRA set rebuilds the pipeline; the same set reuses it. The request also refuses a footprint over the 64 GB per-clip cap (422 `lora_too_large`).
Extend and retake take no LoRA (422 `lora_unsupported`). Proven for real: see the CHANGELOG entry for the clip, its time and its footprint.

**LTX-2.5 Max (LTX25-MAX-01).** `model` `ltx25-max` (or `ltx25-max-bf16`, or the pack id `ltx-2-5-bf16-distilled-mlx-max`) makes a 1024x576 clip of up to 10 s (241 frames at 24 a second)
with a sound track and speech, from words or from a start picture and an optional end picture (`image`, `end_image`, see below; LoRAs: see "LoRAs on LTX-2.5"). It is the Max slot of the LTX-2.5 engine and a
separate quality: `GET /stack/v1/video` has `qualities.ltx25max` in the same shape as `qualities.ltx25` (`ready`, `installed`, `environment`, `install`, `licence`), with
its own runtime (`ltx25-max-gen`, dgrauet/ltx-2-mlx 0.18.0) and its own pack (`ltx-2-5-bf16-distilled-mlx-max`, the ungated mlx-community conversion, distilled set only, 71 GB, the
same licence acceptance as the other LTX models). One `profiles` row: `{ name: "max", size: "1024x576", max_seconds: 10, max_frames: 241, peak_gb: 48.6, admit_gb: 51 }`:
`peak_gb` is the measured OS footprint (`footprint`; the MLX peak reads 37 GB and is not the admission figure), `admit_gb` is what admission reserves (the footprint plus 5 percent), under the owner's
64 GB per-clip cap. A clip that starts from a picture needs `peak_gb_picture` 58.6 and `admit_gb_picture` 61.5 (see the picture memory paragraph above), still under the cap. Any other size is 422 `bad_size`. Standard and Boost stay on the fork runtime and the q8 pack and are not affected. Only one video model is in memory at a time, as with the others.
The runtime must be run with the pack's Gemma 4 folder (`<pack>/gemma4-12b-ltx-v1`): without it the prompt is silently ignored (an unrelated clip, garbled speech). The Stack always
passes it, and the worker refuses a Max request that does not name that folder.

**IC-LoRA restyle (IC-LORA-01).** `POST /v1/videos/restyle` takes `{ source, lora, strength?, prompt, seed?, conditioning? }`. `source` is a finished video job id or an absolute path inside a media folder Home declared; `lora` is an installed IC-LoRA id from the installed-LoRA store (these files are recorded as kind `other` until Commons adds an IC kind). `strength` defaults to 1 and must be 0 to 2; `conditioning` is `source` (default) or `edges`. The prompt must contain text. Only the Max profile runs this mode, at 1024x576 and at most 10 seconds / 241 frames. The Stack prepares an 8n+1 reference, runs `ic_lora` through the LTX-2.5 worker, retains source audio, and returns the usual `{ created, job, data: [{ url, poster_url, width, height, frames, fps, seconds, ... }] }` response; poll the same video job route after 202. Plain 422 refusals say what to fix: non-Max profile, missing/unreadable source, source over 10 seconds, missing installed LoRA, strength outside 0 to 2, or empty prompt. Admission reserves `LTX25_ICLORA_PEAK_BYTES` (81.4 GB measured OS footprint plus 5% headroom). No GPU run is part of this slice.

**Ingredients (INGREDIENTS-01).** `POST /v1/videos/ingredients` makes a clip from one or two reference sheets with the installed LTX 2.5 Ingredients IC-LoRA. It is `multipart/form-data`: `sheet` (one or two PNG files, exactly 768x448, repeat the field), `prompt` (the full "Reference sheet: ... Generated video: ..." text, 1 to 2000 characters), `seconds` (whole number 4 to 8, default 8; frames are 1 + 24 x seconds, at most 193), and optional `seed`, `audience` and `timeout_ms` (same meaning as on `/generations`). Max only, 768x448 (the size the adapter was trained at), memory admission as for restyle. The model makes the sound track. The reply is the restyle shape: 200 with the clip, or 202 with the job to poll, and the finished job serves the mp4 and poster as for any video (mode `ic_lora`). Errors: 400 `bad_sheets` (count, not a PNG, wrong size), `bad_prompt`, `bad_seconds`, `bad_request` (seed, timeout); 409 `ic_lora_missing` (the adapter is not installed) or `ic_lora_changed`; 413 `too_large`; 429 `queue_full`; 503 `not_installed`, `no_memory`, `unsupported`. The adapter `ltx-2.5-22b-ic-lora-ingredients-0.9.safetensors` (Lightricks, LTX-2.x Community licence, gated download) goes into the video style library through `POST /v1/videos/loras/install` or `POST /v1/videos/loras` with base `ltx-2.5` and a `name` that contains `ic-lora-ingredients`; the library stores it as `data/video/loras/lora-<sha>.safetensors`, and the route finds it by that name.

**Refine a finished clip (VF-ENHANCE-01, door only).** `POST /v1/videos/enhance` (multipart `source_video`, an MP4). A missing or non-MP4 clip is a 422 with a plain line. Until the Refine Details adapter is a pinned, installed part the Stack answers 409 `{ code: "not_installed", line }` (the `StackMakeRefusal` shape of spec 0.1.431), stores nothing and runs no model. Home treats the refusal as "keep the original clip".

**Swap a head in a clip (SWAP-01).** `POST /stack/v1/jobs/make` with `{ job: "swap", audience: "adult", clip, references, description?, start_seconds?, seconds, level }`. `clip` and each of the one to nine `references` are a file this Stack already served (a path under `/v1/`) or a `data:` URL. The answer is 202 with the job id and `made_with.shape`; poll `GET /stack/v1/jobs/{id}`. A finished job's `result` holds `files` (`/v1/videos/swap/{id}/video.mp4`), `poster`, the segment count and a `checks` list with one entry per segment (donor reading, tries, mouth flicker ratio, caption residue, pixels changed outside the head). A swap is a composite of the original footage, never a regeneration: the serving video pack's adapter draws only a donor clip per segment, guided by the original, and the composite step (`backend/src/video/compositeSwap.ts`, numpy and OpenCV in its own environment `composite-swap`, built on the first swap) keeps every original pixel outside a tracked head mask at the source's own size and frame rate, with the original sound laid back under the result. Steps in order: erase burned-in captions from the guide and the source; crop one face from each reference (more than nine pictures, a picture with no face and a picture with several people are each refused with the picture's number and what to do); cut the window at real scene changes (a scene longer than one model call is split into near-equal pieces, a shorter piece is played forward and back to fill the call); per segment, draw the donor (a donor within about 30 dB of its guide copied the original and is retaken with the next seed the pack lists, then the job fails); composite with a LAB colour match, grain, a feathered edge, flow-driven temporal smoothing, cowl and occluders kept and canvas around the picture for a head that leaves the frame; check, then join the segments. The job fails at the first segment that fails a check, with one plain line: pixels changed outside the head (before and after the encode), the original head still showing in more than a tenth of the frames, caption text still visible, a mouth that flickers more than the original's, a clip with more than one person in most sampled frames, a donor that copied its guide, and too little free room for any shape (the line names no memory figure). Shape: the largest of the pack's shapes that fits, no larger than `level`; a source taller than wide gets the portrait shapes; `made_with.notes` says when a smaller shape ran. The numbers (shapes, peak per shape, segment length, adapter strength, retake seeds, canvas margin) live only in the video pack (`packs/<part>/model-pack.json` and `recipes/swap.md`); `seconds` is at most 30. The environment build touches only the Python Package Index (privacy row `swap-composite-environment`).

**Extend and retake a Max clip (LTX25-EDIT-01).** Two additive request shapes on `POST /v1/videos/generations` with `model` `ltx25-max` (runtime `ltx25-max-gen`, dgrauet/ltx-2-mlx 0.18.0, classes
`ExtendDistilledPipeline` and `RetakePipeline(distilled=True)`). Same `prompt`, `seed`, `timeout_ms`, `tier` and job API (202, poll, the same `video.mp4` and `poster.jpg` URLs); the result's `mode` is `extend` or `retake`.
- `source_video`: an absolute path to the clip, inside a media folder Home declared (or the Stack's media job folder), resolved by the same rule as `media.edit` inputs, so a clip of 100s of MB is never sent as base64. The Stack reads it, never changes it and keeps no copy after the job.
- `extend_seconds` (1 to 6): appends that long after the source. Mapped to `ceil(seconds x 24 / 8)` latent frames (8 pixel frames each): 4 s is 12 latent frames, 96 pixel frames; a whole number of seconds adds exactly that many. The source stays as it is (re-decoded with the new part, about 39.5 dB PSNR against the source), no visible seam, new speech follows `prompt`.
- `retake_from_seconds` (1 to 9): regenerates from that second to the clip end. Latent start is `floor(seconds x 24 / 8)` (5 s is latent frame 15), the end is always the clip end (31 for a 241 frame clip). The part before is kept (about 39.7 dB). The cost follows the whole source length, not the retaken part.
- Send exactly one of `extend_seconds` and `retake_from_seconds`, with `source_video`. `image`, `end_image`, `size`, `seconds` and `loras` are not taken with an edit (422 `bad_edit`; styles keep `lora_unsupported`).
- Source rules: a picture and a sound track, 25 to 241 frames (a little over 1 s up to 10 s; the longest source measured; an extended clip of 14 s cannot be edited again), at least 768x448. A source that is not on the measured size table or not at 24 a second is re-made first by the Stack's ffmpeg (24 fps, scaled to fill and centre-cropped to the largest table size inside it, never stretched); the reply carries the true `width` and `height`. A source already on the table at 24 fps is copied as it is.
- Refusals are plain 422 before anything queues: `bad_source` (unreadable, no picture, too short, too long, too small), `bad_source_audio` (no sound track), `bad_retake` (the start is at or past the clip end), `bad_edit` (both or neither edit, a missing `source_video`, a picture or size with an edit), `edit_unsupported` (a model other than `ltx25-max`, or a Max runtime without the classes), `source_not_found`, and the media path codes (`path_outside_roots`, `no_roots`, `path_invalid`). When the media service's ffprobe is not on this computer yet, the job probes the source instead and the refusal is the job's `code`.
- Memory: measured OS footprints with a 10 s source, runtime 0.18.0, seed 7 (M5 Max): 1024x576: extend 48.8 GB, retake 56.5 GB (through the Stack worker, which caps the MLX cache at 4.4 GB); 768x448: extend 59.3 GB, retake 59.1 GB (the runtime's own command line, no cache cap). Times with a 10 s source: extend by 4 s about 156 s, retake from 5 s 202 to 422 s depending on how busy the computer is; the cost follows the whole source length. Admission reserves the footprint plus 5 percent (`admit_gb`), under the 64 GB per-clip cap. Both runs need the pack's Gemma folder like every Max run; the worker checks it.
- Status: `GET /stack/v1/video` `qualities.ltx25max` has `extend` and `retake` (true when the installed runtime has `extend_distilled.py` and `retake.py`; before it is installed, when the pinned build is one that ships them), an `edit` object (`extend_seconds`, `retake_from_seconds`, `source`, and `profiles[]` with `extend` and `retake` `{ peak_gb, admit_gb }` per source size) and `extend` and `retake` on each `profiles` row (null where not measured at that size).
- Progress adds stage `source` ("Reading your clip") before `load_text`; the rest are the generate stages (`motion` has 11 steps for an extend, 8 for a retake).

`POST /v1/videos/generations` (JSON) answers like `/v1/images/generations`: 200 `{ created, job, data: [{ url, poster_url, content_type, width, height,
frames, fps, seconds, seed, model, mode, lora_ids, ms, bytes, poster_bytes }] }`, or 202 `{ created, job, data: [] }` when the clip is still going at
`timeout_ms` (30 s unsaid, 30 min at most); then poll. Fields: `prompt` (required, 20000 characters), `negative_prompt` (accepted; the distilled model
runs without guidance, so it has no effect), `image` + `image_source` (see below), `size` (`832x480` default; multiples of 32, each side 256 or more,
area at most 399,360 pixels, so `480x832` also fits and 1280x704 does not), `seconds` (whole, 1 to 5, default 5), `seed`, `loras` (`[{ id, strength }]`, at
most 4, strength 0 to 2, the record's default when left out), `audience` (`all-ages` unsaid, or `adult`), `timeout_ms`. Errors carry `error` (what
happened and what to do) and `code`: 413 `too_large`; 422 `bad_size` `bad_image` `unknown_lora` `lora_not_allowed` `lora_changed` `lora_missing` `too_many_loras` `duplicate_lora` `bad_strength`; 429 `queue_full` (four clips
already waiting); 499 `cancelled`; 500 `failed` `worker_stopped`; 503 `not_available_on_this_computer` `unsupported` `not_installed` `no_memory` `setup_failed`
`model_missing`; 504 `timeout` (15 minutes); 507 `out_of_memory`. A request body that breaks the schema (a sixth second, an empty prompt) is a plain 400.

`GET /v1/videos/generations/{job}` returns `{ job, state, phase, progress, phase_progress, position, error, code, data }`. `state` is `queued`,
`running`, `done`, `failed` or `cancelled`; `phase` is `queued`, `waiting for memory`, `waiting for running jobs` (a Max clip in its window while other jobs still run), `waiting for the computer` (a Max clip in its window with nothing running, held until the computer is free enough; the job stays `running`, MAX-WAIT-REASON-01), `starting`, `setting up` (the first clip only: the Python
environment and the pinned source build once), `loading`, `rendering`, `decoding`, `encoding`, `ready`. `progress` is 0 to 100 over the whole clip,
weighted by where the time goes (decoding is about 85 percent of it); `phase_progress` is 0 to 100 inside the phase. `data` holds the same entry as the
200 answer once `state` is `done`. A job the Stack no longer remembers (restart) but whose files are still held answers `done`; one whose files are gone
is 404 `unknown_job`. `GET .../{job}/video.mp4` serves the clip (H.264, yuv420p, 24 fps, a silent AAC track so a messaging app treats it as a clip, moov box first, titled `MaiPai video`, Range requests supported; a Stack without the video environment's ffmpeg keeps the plain video-only file) and
`GET .../{job}/poster.jpg` the JPEG of frame 0. `GET .../{job}/messages.mp4?title=` is the same clip prepared for messaging apps (made on first request and kept with the result; at most 20 MB, 503 `no_ffmpeg` when the video tools are missing). `POST /v1/videos/messages` (body: an mp4, at most 100 MB; the title goes in a percent-encoded `x-title` header, never the URL) is the stateless form: it returns the prepared file and keeps nothing, for a clip stored before the Stack made them this way. `POST /v1/videos/animated?format=gif|webp` takes an mp4 (at most 100 MB) and returns a looped GIF or animated WebP (default width 480, 160 to 720; default 12 fps, 5 to 20; default full clip, capped at 10 seconds; output at most 25 MB). It keeps no files after the response. If WebP encoding is unavailable, use GIF or MP4. `DELETE /v1/videos/generations/{job}` cancels a queued or running clip (the worker is stopped and its
memory returns) or, for a finished one, deletes its files; Home calls it once it has stored the file. Results are otherwise kept for a day and the
newest 24 under `data/video/results/<job>/`. No prompt and no reference picture is written there, logged, or put in a job record or on the event feed.

GENPREVIEW-01 (stages, ETA, preview). While a clip runs the same status also carries `progress_fraction` (0 to 1, never goes back), `stage`
(`load_text`, `plan`, `load_model`, `motion`, `frames`, `save`), `stage_label` (the stage in words: "Making the motion, step 2 of 3", "Putting the frames
together, 24 of 60"), `step` and `steps` (motion steps finished and in all, only in the `motion` stage), `eta_seconds` (whole seconds left; the countdown only
runs down unless the stage's own measured pace says the run is slower) and `preview_url`. `progress` is `progress_fraction` as a whole percent whenever the
worker reports stages; a worker that reports only phases keeps the old weights. Stage weights are the measured shares of a clip (load 3 percent, plan 1, model
2, motion 9, frames 83, save 2). The ETA comes from the median seconds of each stage over the last seven clips of the same size and length, kept as numbers in
`data/gen-history.json` (a built-in total of about 130 s until there is history). `preview` in the request body (default true) asks for the first-frame
preview: the moment the motion is finished and the long frame-building stage starts, the worker decodes the first latent frame alone (about a second) and writes
`preview.jpg` (up to 480 px on the long side) into the job's work folder; `GET /v1/videos/generations/{job}/preview.jpg` serves it while the job runs, and
`preview_url` is null before then, when `preview` was false, and after the job ends (the clip's own `poster_url` takes over). The preview is deleted with the
job's work folder (done, failed, cancelled, or a Stack restart). Per-step previews of the noisy motion were not built: they need the frame decoder loaded for the
whole motion stage, which is only 9 percent of the clip.

**Reference pictures and styles of real people (MODELS-CENSOR-05, owner ruling 2026-11-02).** `image` is a PNG, JPEG or WebP as base64 (a `data:` URL is
fine), at most 20 MB. The Stack never judges where a picture came from or whom it shows: the models decide for an adult, the app only filters, and Home keeps
the age and audience gates. The Stack keeps a ledger of the sha256 of every picture it generates (hash and time only, 30 days, the newest 2,000). On
`/v1/images/generations` and `/v1/images/edits`, `image_source` (`generated`, `uploaded`, `household_photo`) and `reference_source` are optional and refuse
nothing; they only decide whether the result counts as a picture this Stack made and so may start a later job (a result derived from a photo someone brought
does not). The likeness proofs of LIKENESS-01 are removed: there is no `/stack/v1/likeness` route, no signing key to register, and `consent_proof`,
`reference_proof`, `likeness_proof`, `likeness_subject` and the `likeness_*` error codes no longer exist (an older caller that still sends the fields is
ignored, not refused). A style file whose description names a real person or a public figure is added like any other and is classed adult-only, so it never
reaches a child's or a teen's request.

**LoRAs.** The household library is `data/video/loras/` (one `.safetensors` per record plus `manifest.json`). `GET /stack/v1/video/loras`;
`POST /stack/v1/video/loras` (multipart: `file`, or `path` for a file already on the Stack's computer; `name`, `licence`, `licence_acknowledged`,
`source_url`, `classification`, `strength_default`, `trigger_words` comma separated or a JSON array, `added_by`, `base_model`); `PATCH` and `DELETE /stack/v1/video/loras/{id}`.
The id is `lora-` and the first 16 hex of the sha256. The Stack reads the tensor shapes from the file's header: a LoRA for the 14B model (width 5120) or
the 1.3B model (1536) is refused 422 `wrong_base_model`; a file with no LoRA tensors is `not_a_lora`. An open licence (apache-2.0, mit, cc0-1.0, bsd-2/3-clause,
unlicense, isc, cc-by-4.0) imports as is; any other needs `licence_acknowledged=true` (422 `licence_acknowledgement_required`) and is recorded as
`acknowledged`. `classification` is `all-ages` or `adult-only` and defaults to `adult-only` (uncertain means adult-only); a file whose own metadata, name, tags or
trigger words name adult content is adult-only whatever is asked (409 `classification_locked` on a later try), and one that names a child or a minor in a sexual
context is refused outright (422 `lora_refused`; the word lists are a tripwire in `video/loras.ts`, not a judgement of the pictures). **Who may use which LoRA is
Home's rule**: the clip request names the ids it may apply, and `audience` is a second lock, so an `all-ages` request that names an `adult-only` LoRA
is refused (`lora_not_allowed`) even if Home's list is wrong. A file whose size or time changed since it was added is re-hashed before use (`lora_changed`).
The weights are merged into the model at load, so a LoRA adds about a second. The request body limit is 2 GB for the upload.

`GET /stack/v1/video` returns `{ video: { state, phase, available, code, reason, tier, memory, model, limits, loras_supported, lora_count, audio,
negative_prompt, reference_images, worker, environment, install } }` for Home to enable its control: `state` is `unsupported`, `off` (this tier), `not-installed`
(the model files are missing), `needs-setup` (installed; the first clip builds the environment and starts the worker), `building`, `idle` (the worker waits ten
minutes for the next clip, then exits and returns its memory) or `running`. `install.models` lists the two pins (the 24.2 GB FastWan MLX folder and the 21 MB umt5
tokenizer) shaped as install-plan models to post to `POST /stack/v1/models` (the Stack fills in each folder's pinned file list from its own pin), and
`POST /stack/v1/engines/video-gen/install` builds the pinned mlx-video source and the environment ahead of the first clip. The `video` role in
`GET /stack/v1/roles` follows the same facts: `notInstalled`, `installed`, `loaded` (the worker is up), `ready` (a clip finished in the last hour).
The tokenizer is the one file set the model would otherwise fetch from the Hub at run time; it is pinned, so the worker runs with `HF_HUB_OFFLINE=1` and
makes no network request.

## Music generation (MUSIC-GEN-01 and 02)

ACE-Step 1.5 (MIT; the 2B turbo DiT, a 5 Hz planning LM, the Qwen3-Embedding-0.6B text encoder and the music VAE) runs in process on the Apple GPU,
driven by one JSON-lines worker inside the managed Python 3.12 environment `music-gen`. No `acestep-api` server and no port. The worker starts on the first
song, keeps its models for five idle minutes (`stack.engines.music.keep_warm_minutes`, default 5, `MUSIC_IDLE_MS` overrides; songs come in bursts of edits), then exits and returns its memory. It is never started at boot,
runs with `HF_HUB_OFFLINE=1`, and makes no network request. Tiers: `p128` (songs up to 240 s, quality `quick` or `detailed`, default `detailed`) and `p64` (up to
120 s, `quick` only); `p16` and `p32` answer 503 `not_available_on_this_computer`. Quality is the planning model: `quick` the 0.6B one, `detailed` the 1.7B one.
Design and the measurements: Home `docs/design/music-generation-2026-10-17.md`, sections 3, 4 and 12.

### Song engine choice (YUE2-STACK-01, owner decision 2026-12-04)

`POST /v1/audio/music` keeps one shape. The Stack picks the engine; a caller never names one. A request runs on the **words engine** when it is
`task: "text2music"`, has non-empty `lyrics`, is not `instrumental`, asks for at most 180 s, and the song model is installed. Everything else (an
instrumental, `cover`, `repaint`, `extend`, `edit`, a song over 180 s, or no song model installed) runs on the base engine above. `quality` does not
apply to a words-engine song. The finished song's `model` is the pin that made it (`yue2-3b-q8-gguf` or the base model), and `GET /stack/v1/music`
carries `song_model` (`id`, `installed`, `models`, `remaining_bytes`, `max_seconds: 180`, `used_for`, `peak_gb`, `memory_limit_gb`) beside `boost_model`
and `max_model`. The words engine cannot make a true instrumental (the 2026-12-04 EDM song got empty intro and outro words), so those stay on the base engine.

**Songs that run short of memory or stop (R12d, R12f).** A new song that runs out of memory is made again on a fresh worker one length shorter (180, 90, 60,
30 s) instead of failing; the result's `duration_s` is what was made and `profile.asked_duration_s` what was asked. The measured peak per length lives in
`YUE2CPP_MEMORY_TABLE` (pack `yue2-3b-q8-gguf`; `null` until `scripts/measure-song-memory.sh` is run in a quiet window), and a length whose measured peak does
not fit beside what else is resident starts one rung shorter. `resume_from: <job>` on a new song makes a failed or cancelled song again from the request the
Stack kept in memory (same words and seed, half an hour, never on disk; fields sent with it win). yue-synth keeps no checkpoint, so the whole song is made
again; the answer carries `resumed_from`. An unknown job answers 404 `resume_unknown`.

The words engine is YuE2-3B as an 8-bit GGUF (`Serveurperso/YuE2-GGUF`, pinned to one commit: the Q8_0 backbone and the F32 VAE, each file hashed,
4.3 GB, downloaded and never vendored), run by yue2.cpp (YUE2CPP-01, 2026-12-04: the Q8 build sounded better than the 8-bit MLX port, which had a slight
keyboard tone in distorted guitars). `yue-synth` is built on the computer from two pinned source archives (yue2.cpp and its ggml tree, one commit and
one sha256 each, downloaded) with Apple's command line tools and a pinned CMake wheel, once, inside the `song-gen` environment's folder. The environment
(Python 3.12, mlx-whisper for the sung-word check, numpy, the ffmpeg binary, CMake; no torch) is built by uv from a hashed requirements file the first time a
song is asked for or when the component is installed (`POST /stack/v1/components/yue2-3b-q8-gguf/install`), so an install from nothing needs no other
step and a wiped data folder is rebuilt the same way. Its worker (`music/yue2_worker.py`) makes one song and exits; the tool runs under `/usr/bin/time -l` and
its peak memory footprint is what a song reports. Everything specific to the model (the pins, the request, the arguments, the build commands and the caption
hint) is in the pack `src/packs/yue2-3b-q8-gguf/`. For a heavy genre (metal, hard rock, punk, grunge, hardcore, djent, sludge, stoner) the Stack adds
"overdriven electric guitar, high-gain amp, crunchy palm-muted power chords, loud live band, raw analog recording" to the description unless it already
names the guitar tone. A song holds a 10 GB governor admission: yue2.cpp has no memory-limit setting, and its measured process footprint on the Studio was 8.2 GB (150 s song, maximum resident set 8.7 GB, 2026-12-04), against 11.5 to 12.2 GB for the MLX port under a 36 GB cap. A 60 s song took 95 s at a load average of 12. It returns no `lrc`; the sung-word check
(`transcribe: true`) uses the same Whisper pin as the base engine. Proof from nothing: `scripts/prove-song-yue2.sh`.

`POST /v1/audio/stems` accepts `{ source, source_sha256, model: "htdemucs", timeout_ms? }`. `source` is base64 of an unchanged m4a this Stack made; both the hash and made-here ledger entry must match. A successful response's `data` lists the present stems as AAC `audio/mp4` files at 44.1 kHz stereo; stems below RMS `1e-4` are omitted. The queued job reports `loading`, `splitting` and `encoding`, supports `DELETE /v1/audio/stems/{job}`, and returns 202 with an empty `data` array when it outlasts the wait. Results share music's ten-minute, newest-six retention. `GET /stack/v1/stems` reports model installation and the 2 GB governor admission. Demucs 4.1.0 loads the pinned safetensors model through its own `demucs.hf.load_safetensors_model` loader; the YAML manifest, checkpoint revision and checksums are pinned in the Stack catalog.

### Score transcription (SCORE-STACK-01)

`POST /v1/audio/score` accepts multipart `file` or JSON `{ path }` for a file on the Stack host and answers `{ id }`. Poll `GET /v1/audio/score/{id}` for state, progress, `tempo_bpm` and the MIDI and notes URLs, then fetch `GET /v1/audio/score/{id}/file?kind=midi|notes`. The JSON file contains sorted `{ start, end, pitch, velocity }` notes in seconds and MIDI pitch, capped at 20,000. Audio is converted to 22.05 kHz mono before transcription. Clips are limited to 10 minutes; cut a longer clip and send it again. Score jobs use the music queue and reserve 1 GB. `GET /stack/v1/score` reports readiness. The Basic Pitch 0.4.0 model is bundled with its Apache-2.0 package; no model download or licence acceptance is needed. Runtime transcription is offline.

### Sound effects (MP-07)

`POST /v1/audio/sound` accepts `{ prompt, seconds?, seed?, steps?, loop?, tier?, timeout_ms? }`: `prompt` the sound in words (at most 1,000 characters), `seconds`
1 to 47 (default 5), `seed` 0 to 2^32-1 (random when left out, returned in the result), `steps` 4 to 16 (default 8, the count the model is distilled for), `loop`
only `false` for now (`true` is 422 `unsupported_option`). It answers like the music route: 200 `{ created, job, data: [{ url, content_type: "audio/mp4",
duration_s, seed, model, ms, bytes, licence }] }`, or 202 `{ created, job, data: [] }` past `timeout_ms` (60 s unsaid); then poll `GET /v1/audio/sound/{job}`
(`{ job, state, phase, progress, progress_fraction, stage, stage_label, eta_seconds, position, error, code, data }`; stages `load`, `sound`, `save`, labelled
Getting ready, Making the sound, Saving) and fetch `GET /v1/audio/sound/{job}/file` (AAC-LC in m4a, 44.1 kHz stereo, 192 kbps, moov first, no tags; Range
supported). `DELETE /v1/audio/sound/{job}` cancels or frees, as for songs. Errors: 422 `bad_request`, `too_long`, `bad_range`, `unsupported_option`, `silent`;
429 `queue_full` (four sounds waiting); 503 `not_available_on_this_computer` (p16), `unsupported`, `not_installed`, `no_memory`; 504 `timeout` (3 minutes);
507 `out_of_memory`. The worker makes the clip one second longer than asked, cuts the model's silent tail (after the last 50 ms block above -60 dBFS, or 45 dB
under the loudest block for a quiet sound) and the extra second, fades the last 20 ms, and sets the loudness to -16 LUFS integrated (ffmpeg loudnorm, two
passes, linear gain capped at +24 dB, a limiter at -2 dBFS) with the Stack's managed ffmpeg: `duration_s` is the asked length or less when a one-shot ends
sooner, and Home needs no tool of its own. A sound is held in the music result store (ten minutes, newest six, shared with songs) and recorded as made here,
so a later `POST /v1/audio/music` `edit` (trim, fade, loudness) may start from it. The description is held in memory under a token and never written to a
job record, a log or the result folder. Sounds share the music generator queue and hold one governor admission of 6.5 GB (measured 5.27 GB peak footprint for
the whole worker on the Studio, 2026-11-13, the same for 2 s and 47 s); a warm sound takes 2 to 12 s, a cold one about 20 s more. The worker exits after the
music keep-warm window (`stack.engines.music.keep_warm_minutes`, 5 minutes by default) and runs offline: `HF_HUB_OFFLINE=1`, no token, no proxy, the T5Gemma
text encoder read from the pinned folder (`model_path`; `repo_id` and `subfolder` dropped), the stable-audio-3 hub loader never called.

`GET /stack/v1/sound` returns `{ sound: { state, available, code, reason, tier, memory: { fits, reason, peak_gb }, model: { id, installed, licence,
licence_accepted_at }, limits: { min_seconds, max_seconds, default_seconds, min_steps, max_steps, default_steps, max_prompt_chars, queue_max, target_lufs, loop },
output: { content_type, sample_rate, channels }, worker: { alive, idle_exit_seconds }, environment: { engine, version, source, ready }, install: { component,
models, remaining_bytes } } }`, the same envelope as `GET /stack/v1/music`; `state` is `unsupported`, `off` (p16), `not-installed`, `needs-setup`, `building`,
`idle` or `running`. Home installs it as the component `stable-audio-3-small-sfx` (group `music`, optional on p32 and up, disk-plan row `sound-effects` with its
engine row `engine:sound-effects`) through `POST /stack/v1/components/stable-audio-3-small-sfx/install` with `accepted_licence:
"stability-community-gemma-2026-11-13"`: the component's `licence` object names the Stability AI Community License and the Gemma Terms of Use, and the install
answers 409 `licence_required` until an admin has accepted it once (the LTX-2.5 mechanism). The pin is the ungated, unmodified mirror
`ddalcu/Stable-Audio-3-Small-SFX-MLX-Serve` at `977fd479`, every file by sha256 and size (3.49 GB, LICENSE.md, LICENSE_GEMMA.md and NOTICE included); the engine
`sfx-gen` is Stability AI's `stable-audio-3` source at commit `790793b` (MIT) with a hashed torch 2.7.1 requirements file. Home shows "Powered by Stability AI"
where sounds are made and stamps the licence from `data[0].licence`.

`POST /v1/audio/beats` accepts `{ source, source_sha256, timeout_ms? }`, where `source` is base64 audio up to 40 MB and 12 minutes. It returns `{ tempo_bpm, meter, beats[], downbeats[], sections[{start_s,end_s,label}], confidence, downbeat_confidence, duration_s, engine: "librosa" }` in `data`; poll or cancel at `/v1/audio/beats/{job}` and `GET /stack/v1/beats` reports readiness. Results contain numbers only and are held in memory. The worker runs offline with librosa and has no model file.

`POST /v1/audio/voice-convert` accepts `{ source, reference, source_sha256?, reference_sha256?, pitch_shift?, auto_shift?, timeout_ms? }`; both audio values are base64. The source vocal may be up to 40 MB; the reference must be 6–30 seconds, and the optional pitch shift is an integer from -12 to 12 semitones. Defaults are `pitch_shift: 0` and `auto_shift: false`, preserving the source key. The same job poll, cancel and fetch flow returns one AAC `audio/mp4` vocal at `/v1/audio/voice-convert/{job}`; a conversion that outlasts its wait returns 202 with `data: null`. Results use music's ten-minute, newest-six retention. `GET /stack/v1/voice-convert` reports installation and limits. SoulX-Singer SVC and its RMVPE pitch model are pinned by Hugging Face revision and SHA-256; Apache-2.0. Audio and names are never logged. The worker is offline after installation and runs under the music-role 6.5 GB admission reservation.

`POST /v1/audio/speech/recorded` submits a non-realtime Fish Audio Drama 3 job. It accepts `{ text, reference?, reference_text?, reference_sha256?, speakers?, format?, timeout_ms? }`; text is up to 4,000 characters and is passed through unchanged, including inline cues such as `[angry]`, `[shouting]`, `[whispers]` and `[laughs]`. A reference or each of up to four `speakers` entries contains base64 audio and its transcript; clips must be 6–30 seconds and no larger than 40 MB. If a transcript is missing and no usable local transcriber is available, the request is rejected with “This reference needs the sample's words.” `speakers` and `<|speaker:N|>` text are passed to one model call for dialogue. `format` is `m4a` (AAC 192 kbps) or `wav`; output is mono at the model's native sample rate. Poll and cancel at `/v1/audio/speech/recorded/{job}`, fetch at `/v1/audio/speech/recorded/{job}/file`; a long render returns 202 with `data: null`. `GET /stack/v1/speech-recorded` reports tier support and limits. Fish Audio Drama 3 4-bit weights, tokenizer, `LICENSE` and `NOTICE` are pinned file-by-file at one Hugging Face revision under `fish-audio-community`; the model runs offline after install. Recorded speech has a separate `mlx-audio` 0.6.4 environment and a 30 GB admission reservation, and does not replace live Chatterbox Turbo.

### Long-file transcription (CAPTION-01b)

`POST /v1/audio/speaker-embedding` accepts a WAV (multipart `file` or JSON `audio_base64`) or raw 16 kHz mono float32 / signed 16-bit PCM with `audio/pcm;rate=16000;channels=1;format=float32` or `format=s16le`. Clips must be 1–15 seconds. It returns `{ model_id: "nemo-titanet-small-v1", dim, embedding }`; `dim` comes from sherpa-onnx's extractor. The vector is returned unchanged for Home to compare. Audio and vectors are held only for the request and never logged or stored; logs contain duration and status only. A missing `titanet-small-en` returns 503 with the install step.

`POST /v1/audio/separate` takes JSON `{ audio_base64, reference_embedding?, reference_embeddings? }`: a 16-bit PCM WAV (8 to 48 kHz) or raw 16 kHz mono s16le, 1 to 15 seconds, at most 1,000,000 base64 characters (so send long clips as 16 kHz mono; more is a 413 `too_long`). It returns `{ model_id, sample_rate: 16000, streams: [{ audio_base64, score, share }, { audio_base64, score, share }], ms }`, each stream a 16 kHz mono WAV. `score` is the cosine between the reference (a 192-number vector from `speaker-embedding`) and that stream's own vector; with `reference_embeddings` (1 to 8 vectors, not beside `reference_embedding`) it is the highest over them. It is `null` without a reference, for a silent stream, or when the stream cannot be embedded. `share` (0 to 1, the two sum to 1) is how much of the input that stream holds, from a least squares fit of the input as `a*stream1 + b*stream2`; the streams are levelled alike, so their loudness does not say it. On computer voices a clean one-voice clip's smaller share is usually under 0.01, and two voices within 10 dB give at least 0.13. Errors are `{ error, code }`: 400 `bad_audio` or `bad_reference`, 413 `too_long`, 422 `too_short`, 500 `failed`, 503 `not_installed`, `setup_failed` or `no_memory`. A body that is not this shape is a 400 with `error` only. Nothing is stored or logged. The worker is MossFormer2_SS_16K, an optional part (macOS 14 or later on Apple silicon); until it is installed a good request answers `not_installed`. It starts on the first call, stays warm, and stops after two idle minutes or when the memory governor needs the room.

`POST /v1/audio/enhance` accepts one WAV as raw `audio/wav`, multipart `file`, or JSON `{ audio_base64 }` (maximum 20 MB and 60 seconds). It returns a cleaned 48 kHz mono WAV with the input duration. MossFormer2 SE 48K fp16 is pinned to its Hugging Face revision and SHA-256 under Apache-2.0. Install “Voice: echo and noise remover (MossFormer2 SE)” from Home's Engines page before calling it. Audio is held only for the request; the worker exits after processing, so the model is not kept resident.

`POST /v1/audio/mouth-timings` accepts multipart `audio` (mono or stereo WAV, 16/24/32-bit PCM or 32-bit float, up to 30 seconds) and `text` (1–2,000 characters). It resamples to 16 kHz and returns `{ words: [{ text, start, end }], recognizer, duration_s }`; times are recognizer token spans rounded to milliseconds. The text is length-checked but not stored or logged. It uses the already resident `stt` recognizer and immediately returns 409 `busy` during live speech or another recognizer request, so it never queues ahead of a person's speech. A recognizer without token timestamps returns 501 `no_timestamps`; malformed or overlong audio returns 400 `bad_audio`, and an unavailable recognizer returns 503. Home falls back to the speech level meter for every refusal.

`POST /v1/audio/transcriptions/jobs` accepts `{ source, source_sha256, from_s?, to_s?, language?, vocabulary?, timeout_ms? }`. `source` is base64 of audio or video, at most 250 MB and three hours; the Stack verifies the checksum, probes for an audio track, and extracts mono 16 kHz PCM with its pinned ffmpeg. Ranges must be sent as a pair and lie within the file. The optional language is English (`en`, `en-US`, `en-GB`); another value returns 422 with the next step. Vocabulary is accepted as a hint, but this Parakeet model does not apply hotwords, so `data.vocabulary_applied` is false.

The installed Parakeet TDT 0.6B v2 int8 recognizer and Silero VAD already loaded by `stt` find speech spans; each span returns `{ start, end, text, words, confidence? }`, with absolute file seconds and per-word timestamps where available. The top-level result is `{ language: "en", segments, vocabulary_applied }`. POST waits 30 seconds by default (up to 30 minutes) and returns 202 with `data: null` if still running; poll `GET /v1/audio/transcriptions/jobs/{job}` and cancel or delete with `DELETE` at that path. Transcript contents are held in memory only and disappear on restart. Rule 6a logs counts and milliseconds only. The job reserves up to 8.5 GB for the 1.94 GB Parakeet model and audio buffers; range requests scale the audio portion with the range duration. Files over 250 MB or three hours return 413, invalid media and ranges return 422, and unavailable engines or memory return 503.

Selected range: `from_s` and `to_s` are cut by ffmpeg, so only that range is extracted and transcribed, and all times stay on the original file's clock. Speaker detection (CAPTION-01g): send `diarize: true` and optionally `num_speakers` (1 to 20; 422 without `diarize`). The result then adds `speakers: [{ id: "spk-1", label: "Speaker 1" }]`, `segments[].speaker` (the id of the speaker with the most overlap), `diarization` (`done` or `unavailable`) and, when unavailable, a plain `diarization_note`; a missing model or failed diarizer still returns the full transcript. Detection runs locally with pyannote segmentation 3.0 and NVIDIA TitaNet small, and adds 0.4 GB to the job's admission.

### Lyric timing (MUSIC-GEN-20b)

`POST /v1/audio/align` accepts `{ source, source_sha256, lyrics, origin?, from_s?, to_s?, timeout_ms? }`. `source` is base64 of an audio file, at most 40 MB and 4 minutes; `lyrics` is plain text, one lyric line per line (blank lines allowed), at most 8000 characters. The provenance rules are stems': without `origin` (or with `made_here`) the source must be an unchanged m4a this Stack made and its ledger entry must match; `origin: "owned_file"` accepts any m4a, mp3, wav, flac or ogg file and writes nothing to the ledger. The reply is `{ created, job, data: { words, aligned_words, total_words, line_starts } }`: `words` is one `{ t, end, text }` per placed word in seconds (`text` is the lyric's own spelling), `total_words` counts the words the aligner can read (Latin letters and apostrophes; notes and other scripts are skipped), and `line_starts` has one entry per source line, the index in `words` of that line's first placed word, or `-1` for a blank line or one with no readable word. Only the alignment is done here: no score threshold, no anchor filtering, no interpolation (Home does those). A file that aligns no word fails with a plain message. `from_s` and `to_s` (seconds, sent together, `from_s` at least 0, `to_s` after `from_s`, the window at most 4 minutes; anything else is a plain 400) align only that window of the song against the lyrics given: the worker decodes just the window with the bundled ffmpeg (mono, 16 kHz), and every returned `t` and `end` is on the original file's clock (`from_s` added), so Home can show a first alignment from the opening ~40 s and run the full pass later. The reply keeps its shape and adds `data.window: { from_s, to_s }`; without the two fields nothing changes. The lyrics sent should be the ones sung in the window; words the window does not contain are simply not placed.

The job reports `loading` and `aligning`, supports `DELETE /v1/audio/align/{job}` and `GET /v1/audio/align/{job}`, and returns 202 with `data: null` when it outlasts the wait. The word timings are the person's lyrics, so they are held in memory only (the newest twelve), never written to disk, and gone on a restart. Rule 6a: the Stack's log carries counts and milliseconds only (`align.done`: words, total, lines, ms), never a lyric word or a file name, and every error message is a fixed sentence with any lyric word blanked. The model is torchaudio's `MMS_FA` bundle (Meta's MMS wav2vec2 CTC aligner, CC-BY-NC-4.0), pinned by sha256 as the optional component `mms-fa-align` (1,262,047,414 bytes) and installed through the normal download path; the worker runs with no network (`HF_HUB_OFFLINE=1`, `TORCH_HOME` on this computer, no token or proxy). Admission is a tool-class job of 11.1 GB for a full file, the measured footprint of a 4 minute song; a windowed request is admitted at 2.1 GB plus 0.046 GB per window second, never below 3.8 GB (3.94 GB for 40 s, 4.86 GB for 60 s, 7.62 GB for 120 s), computed from `to_s - from_s` before admission (memory grows with length: 3.8 GB at 40 s, 4.7 GB at 60 s, 7.4 GB at 120 s, 11.0 GB at 240 s on the Studio; a 60 s song takes about 7 s warm, a 4 minute song about 38 s).


The on-demand MUSIC-GEN-17 bench measures sung-word recall, unmatched heard words with their times and LRC sections, and a squeezed ending. Run `python3 backend/scripts/bench/music-sung-words.py --stack http://127.0.0.1:<scratch-port> --lyrics <file> --caption "rock vocals" --seconds 60 --seed 42 --quality quick --whisper <model-dir> --out <dir>` with an existing local whisper model directory and a scratch Stack, never the live one. It saves `song.m4a`, `job.json` and `report.json`; a repeated LRC timestamp in the last 1.5 seconds fails (exit 1), with the preceding line included in the reported tail. Extra heard words are diagnostic only because whisper can mishear growled vocals. Pass exits 0; an error exits 2. This bench never runs in the gate.

`POST /v1/audio/music` (JSON) answers like the picture and video routes: 200 `{ created, job, data: [{ url, content_type, duration_s, seed, model, task, ms, bytes,
lrc }] }`, or 202 `{ created, job, data: [] }` when the song is still going at `timeout_ms` (60 s unsaid, 30 min at most); then poll. Fields: `task` (required:
`text2music`, `cover`, `repaint`, `extend`, `edit`), `caption` (style, mood, instruments, voice), `lyrics` (ACE-Step's tagged form), `instrumental`, `duration_s`
(`text2music` only: 10 to the tier's longest, default 60), `bpm` (30 to 300), `key`, `language`, `seed`, `quality`, `source` (base64 of an m4a this Stack made,
unchanged; at most 40 MB) with `source_sha256`, `from_s` and `to_s` (`repaint`: at least 2 s), `add_s` (`extend`: 5 to 120 s, default 20; `at` is `end` or `start`),
`strength` (`cover`: 0.1 to 1, default 0.6), `transcribe` (optional boolean; returns the locally transcribed words once to this job's caller and fails closed with `transcript_unavailable` if sung words cannot be read; an instrumental answers an empty transcript unless `transcribe_instrumental: true` is also sent, which runs the speech model on it too, so a song that should have no words is checked for words, an empty text being the expected answer and a check that cannot run failing with `transcript_unavailable`), `edit` (`{ op: trim | fade | loudness, from_s, to_s, seconds, where, lufs }`), `title` (written into the file), `timeout_ms`.
A `text2music` song needs a `caption` or `lyrics` (an instrumental needs a `caption`); the other tasks need `source`, and `repaint` needs `from_s` and `to_s`. The
chat model writes the lyrics; the Stack never asks ACE-Step to. Errors carry `error` (what happened and what to do) and `code`: 413 `too_large`; 422 `bad_request`
`bad_range` `too_long` (4000 characters of `caption` or `lyrics`) `source_not_made_here`; 429 `queue_full` (four songs already waiting); 499 `cancelled`; 500 `failed`
`worker_stopped`; 503 `not_available_on_this_computer` `unsupported` `not_installed` `no_memory` `setup_failed` `model_missing`; 504 `timeout` (10 minutes); 507
`out_of_memory`. A body that breaks the schema (an unknown `task`, a negative seed) is a plain 400.

`GET /v1/audio/music/{job}` returns `{ job, state, phase, progress, progress_fraction, stage, stage_label, eta_seconds, position, error, code, data }`. When `transcribe: true` was sent, `data[0].transcript` contains the locally transcribed sung words once; it is held in memory and removed after delivery or result expiry. `state` is `queued`,
`running`, `done`, `failed` or `cancelled`. `stage` is `load`, `plan`, `music`, `mix` or `save` and `stage_label` says it in plain words: "Getting ready", "Planning the
song", "Making the music", "Mixing it down", "Saving". `progress_fraction` (0 to 1, never goes back) is weighted by measured stage times and `progress` is the same as a whole
percent; `eta_seconds` is whole seconds left, from the medians of the last seven jobs of the same task and length kept as numbers in `data/gen-history.json` (the built-in
times for a 60 s song are plan 16 s, music 1.4 s, mix 2.7 s, save 1 s, and no load when the worker is warm; the countdown only runs down unless the stage's own pace says
the run is slower). An edit skips plan and music, and a skipped stage counts as done. A job the Stack no longer remembers (restart) but whose file is still held answers
`done`; one whose file is gone is 404 `unknown_job`. `GET /v1/audio/music/{job}/file` serves the song (`audio/mp4`: AAC-LC, 48 kHz stereo, 256 kbps, the moov box first,
no tags except `title`; Range requests supported). `DELETE /v1/audio/music/{job}` cancels a queued or running job (the worker is stopped and its memory returns) or,
for a finished one, frees its file; Home calls it once it has stored the file. Results are held about ten minutes (`MUSIC_RESULT_TTL_MS`) and the six newest under
`data/music/results/<job>/`. No caption, lyrics, title or source song is written there, logged, or put in a job record or on the event feed; the lyric timings (`lrc`) are kept in
memory only, for as long as the song is held.

**The made-here ledger.** A change (`cover`, `repaint`, `extend`, `edit`) starts only from a song this Stack wrote. The Stack records the sha256 of every m4a it writes (hash
and time only, 30 days, the newest 2,000, in `data/music/made-here.json`) and checks the bytes it is given, so Home must send the stored file unchanged. Any other song is
422 `source_not_made_here` with "I can only change a song that was made here."; `source_sha256`, when sent, must equal the bytes' sha256 (422 `bad_request` otherwise). There is
no way to bring a recording in (Home's note, section 9: no uploaded audio and no real person's voice in v1).

**Edits.** `task: edit` runs no model: the worker trims, fades or normalises the decoded samples and encodes the file again, well under a second. It takes no governor
admission, but it goes through the same single chain as a song, so the worker is never shared: an edit sent while a song is being made starts when the song ends.

Memory: a song holds one governor admission through the generator queue (jobs run together when their peaks fit; one that does not fit shows `waiting for memory`)
of `MUSIC_PEAK_BYTES` (33 GB: the measured 32 GB peak of a 240 s detailed song plus a gigabyte; a requested transcript adds 2 GB, for 35 GB total). XL qualities reserve 52 GB, or 54 GB with a transcript. A song that can never fit beside what is resident is 503 `no_memory` at once, and so is any song while
the memory watchdog's level is not `normal`. Four songs may be waiting (429 `queue_full`).

`GET /stack/v1/music` returns `{ music: { state, available, code, reason, tier, memory, model, transcribe: { available, instrumental }, limits, quality, default_quality, tasks, worker, environment, install } }` for Home
to enable its control: `state` is `unsupported`, `off` (this tier), `not-installed` (the model files are missing), `needs-setup` (installed; the first song builds the environment
and starts the worker), `building`, `idle` (the worker waits five minutes for the next song, then exits) or `running`. `limits` holds `min_seconds` (10), `max_seconds` (the tier's, 0 when
off), `default_seconds`, `min_bpm`, `max_bpm`, `min_extend_seconds`, `max_extend_seconds`, `max_text_chars`, `max_source_mb` and `queue_max`; `quality` is the list this tier offers
and `default_quality` the one used when a request names none. `install.models` lists the two pins (the 10.1 GB ACE-Step folder, with the 1.7B planning LM, and the 1.37 GB 0.6B
planning LM) shaped as install-plan models to post to `POST /stack/v1/models`; the optional Whisper large-v3-turbo MIT model is a separate music component. `transcribe.instrumental` is true on a Stack that runs the speech model on an instrumental when a job sends `transcribe_instrumental` (a caller that must check a song with no words for words refuses an older Stack that lacks the field). `transcribe.available` is true only when its verified files and `mlx-whisper` runtime are installed. `POST /stack/v1/engines/music-gen/install` builds the pinned ACE-Step source and the
environment ahead of the first song. The `music` component (`GET /stack/v1/components`, group `music`, "Music: ACE-Step 1.5", optional, `p64` and `p128`) installs and removes
both. The `music` role in `GET /stack/v1/roles` follows the same facts: `notInstalled`, `installed`, `loaded` (the worker is up), `ready` (a song finished in the last hour).
The worker is handed a checkpoints folder the Stack assembles with links from the two pinned model folders; ACE-Step writes its own model code (two .py files) into the DiT
folder there, which is why the model repository's copies of those two files are not pinned (the code that runs is the pinned package's).

## Picture generation (IMGGEN-STACK-01 and 02, IMGGEN-EDIT-01, IMGGEN-LORA-01)

FLUX.2 Klein 4B (Apache-2.0) is the default on every tier (owner ruling 2026-10-17: plain pictures stay fast, about 4 s); Z-Image-Turbo (Apache-2.0, 13 to 30 s, the most community LoRAs) is the optional second model on a 128 GB Mac, chosen by name or by a LoRA made for it. Both run on mflux 0.23.0 (MLX, Apple GPU)
inside one managed Python 3.12 environment and one worker process that exists only while picture work does: it starts on the first request, waits ten
minutes (`IMAGE_IDLE_MS`) for the next one, then exits and returns its memory. It is never started at boot and never kept warm. The weights are pinned
model records (revision, sha256, bytes, licence per file; about 16 GB for Klein, 33 GB for Z-Image) placed in the hub cache, and the worker runs with
`HF_HUB_OFFLINE=1`. When at least one family is installed on an Apple silicon Mac with 32 GB or more, this path answers `image`; with none installed the
role stays on the supervised ComfyUI checkpoint exactly as before (`GET /stack/v1/roles` shows which). Design and the measurements: Home
`docs/design/image-engine-2026-10-17.md`.

Memory: a job holds one governor admission through the generator queue (jobs run together when their peaks fit; one that does not fit shows
`waiting for memory`): Klein 8-bit 15 GB (13 GB at 4-bit on a 32 GB Mac, which is the only change a tier makes), Klein reference edit at bf16 18 GB,
Z-Image-Turbo 34 GB (p128 only), plus 1 GB while LoRAs are applied (unbaked: about 0.6 s a picture slower, no rebuild to change a scale). A request that can
never fit beside what is resident is 503 `no_memory` at once. Four jobs may be waiting (429 `queue_full`).

`POST /v1/images/generations` (JSON) answers 200 `{ created, job, data: [Pic] }` within `timeout_ms` (two minutes unsaid, 30 minutes at most), or 202
`{ created, job, data: [] }` past it; then poll. Fields: `prompt` (required, 20000 characters), `model` (`image` or unsaid for the default; `flux2-klein-4b`;
`z-image-turbo`), `size` (`1024x1024` unsaid; 256 to 2048 a side, multiples of 16), `n` (1 to 4; seeds `seed`, `seed+1`, ...), `seed`, `steps` (4 for
Klein, 9 for Z-Image; at most 12 and 20), `negative_prompt` (accepted, no effect: the distilled models run without guidance), `loras`
(`[{ id | sha256, scale }]`, at most 4, scale 0 to 2, the record's default when left out), `audience` (`all-ages` unsaid, or `adult`), `init_image` (base64,
at most 40 MB, `image_source` optional) with `strength` (0.05 to 1, default 0.6) for image to image, `preview` (default true: the status carries a small preview picture while the job runs, see below; false skips it), `timeout_ms`. A LoRA selects the base model it
was made for (a request that mixes bases is 422 `wrong_base_model`). `Pic` is `{ url, thumbnail_url, b64_json (the waiting reply only), content_type, seed,
width, height, model, steps, ms, lora_ids, mode }`. Errors carry `error` (what happened, what to do) and `code`: 413 `too_large`; 422 `bad_size` `bad_steps`
`bad_image` `unknown_lora` `wrong_base_model` `lora_not_allowed` `lora_changed` `lora_missing` `too_many_loras` `duplicate_lora` `bad_strength`; 429 `queue_full`;
499 `cancelled`; 500 `failed` `worker_stopped`; 503 `not_available_on_this_computer` `unsupported` `not_installed` `no_memory` `setup_failed` `model_missing`;
504 `timeout`; 507 `out_of_memory`. A body that breaks the schema is a plain 400.

`GET /v1/images/generations/{job}` returns `{ job, state, phase, progress, phase_progress, position, error, code, data }`; `state` is `queued`, `running`,
`done`, `failed` or `cancelled`; `phase` is `queued`, `waiting for memory`, `starting`, `setting up` (first picture only), `loading`, `rendering`, `decoding`,
`ready`. `progress` is 0 to 100 over the whole job (5 percent loading, then the step and decode share, per picture of `n`). The job is also on
`GET /stack/v1/jobs/{id}` (`percent`, `position`, `status`, and `result` `{ job, model, mode, ms, images: [{ index, seed, width, height }] }`). `GET
/v1/images/generations/{job}/{index}.png` is the picture (a fresh PNG with no metadata) and `.../{index}.thumb.jpg` its 384 px JPEG. `DELETE
/v1/images/generations/{job}` cancels a queued or running job (the worker stops between steps; one that does not answer in ten seconds is killed and its
memory returns) or deletes a finished job's files; Home calls it once it has stored them. Results are kept a day and the newest 48 under
`data/images/results/<job>/`. No prompt and no input picture is written there, logged, or put in a job record or on the event feed. Every picture the Stack
generates is recorded by hash for the video reference-picture gate (VIDEO-GEN-12).

GENPREVIEW-01 (steps and preview). While a picture runs the status also carries `progress_fraction` (0 to 1, never goes back), `stage` (`load`, `plan`,
`steps`, `decode`), `stage_label` ("Drawing, step 2 of 4"), `step` and `steps` (denoising steps finished and in all), `eta_seconds`, `preview_url` and
`preview_step`. After each denoising step the worker estimates the finished picture from the last two latents (the schedulers are Euler steps along a straight
line, so the point at sigma 0 is a linear extrapolation), average-pools the latents to a grid that decodes to about 256 px, runs the VAE on that, and writes
`preview.jpg` (JPEG, about 5 KB) into the job's work folder; `GET /v1/images/generations/{job}/preview.jpg?v=<n>` serves the newest one while the job runs
(`v` rises with each new file) and answers 404 `no_preview` before the first step finishes, when `preview` was false, for edits, and after the job ends (the
folder is removed with the job; a cancelled or failed job leaves nothing, and a Stack restart sweeps strays). `preview_step` is the step it shows. With `n` above
1 the preview is of the picture being made now. Measured on the Studio: the previews add about 3 percent to the worker's time for a 1024 x 1024 Klein picture
(4.25 s to 4.39 s median of 12 pairs), and about 1.5 percent for Z-Image-Turbo (13.29 s to 13.49 s median of 6 pairs, nine previews a picture). The ETA history is kept per size and picture model.

**Edits.** `POST /v1/images/edits` (multipart) gains two operations that run Klein's reference edit at bf16 (8-bit left a plant in the picture it was asked
to remove): `edit` (field `instruction`, one picture; the whole picture may change) and `edit_masked` (also `mask`, white is changeable, and/or `region` as
`x,y,w,h` fractions; `feather` 0 to 64 pixels, default 12). The Stack crops the changed area with context when it is under a quarter of the picture, edits at
up to 1024 px on the long side, and composites the result through the feathered mask, so the original pixels outside the mask and its feather ring are
unchanged bit for bit (0 feather: exactly the mask). `seed`, `steps`, `timeout_ms` as above. The reply is the generation reply (200 or 202, `Pic` with `mode`
`edit` or `edit-masked`, files under `/v1/images/generations/{job}/0.png`); extra codes: 422 `instruction_required` `mask_required` `bad_region` `mask_empty`.
IMGEDIT-01 additions (additive): `edit` and `edit_masked` take up to two extra pictures, `reference` and `reference2`, that the edit draws on ("add the woman from the
second picture to the bench"). Each is declared like the main picture (`reference_source`, `reference2_source`: `generated`, `uploaded` or `household_photo`) and a
`household_photo` reference is accepted like any other.
With a reference the whole scene goes to the model (no crop). `GET /stack/v1/image` reports `edit.references` (0 on a Stack that cannot).
H3-IMAGE-STACK-01 additions (additive): `model: "minimax-h3-image"` on `POST /v1/images/generations` and the new optional `model` field of `POST /v1/images/edits` (`flux2-klein-4b`, the default, or `minimax-h3-image`) select MiniMax H3-Image, one model for new pictures and edits; the route default does not change. It runs 6 steps always: a different `steps` is ignored and the 200 or 202 reply and `GET /v1/images/generations/{job}` carry `notes` (an array of plain sentences, absent when empty). It takes no LoRAs and no `init_image` (422 `unsupported_init_image`; send an edit), and an edit with it is by instruction only (a `mask`, `region` or `edit_masked` answers 422 `unsupported_edit`). Its edits take the picture being changed and up to 15 more (`reference`, `reference2`, then `reference3` to `reference15`, each with `reference<n>_source`), 16 pictures in all; plain edit text is prefixed with `Using <Picture 1>: ` (and `<Picture 2>` and so on) unless it already names a `<Picture n>`. `GET /stack/v1/image` lists it under `models` with `steps_fixed`, `max_references`, `peak_gb` (resident) and `stream_peak_gb`, and lists the installed edit models in `edit.models`. The licence (MiniMax-H3-Image Community License) is accepted in Settings before the install, through the component's licence notice.

IMGGEN-KLEIN3-01 adds optional `model: "flux3-image-klein"` for text-to-picture generation through the shared mflux 0.25.0 worker. It uses the pinned bf16 distilled files at `black-forest-labs/flux-3-image-klein` revision `09561231f44e41381c461caf53d5452005a60ac9`, runs 16 steps, and supports prompted lettering. Its local word bench scored 18 to 19 of 20 (H3 scored 13 to 15 of 20). Edits accept the source picture and up to nine reference pictures; masks and regions use the shared edit pipeline. LoRAs are not supported. The 34 GB peak and 16 to 25 second time are measured with diffusers; mflux peak is not yet measured. The model is optional and does not change the default or H3 recommendation. Its FLUX Kommunity License v.1.0 is presented and accepted in Settings before download.
Two more tool operations, Apple's on-device person finder (macOS 14 and later, a small helper compiled once like the foreground finder): `find_people` answers `data[0].people`
(numbered boxes as fractions of the picture, each person's main blob only) and a copy of the picture with the boxes drawn and numbered; `erase_people` (field `people`: `1,3` or `all`)
erases those people and fills the place with LaMa; `people_mask` (same field) answers the grown mask of those people (white on black PNG) for `edit_masked` to fill with the picture model (2.6 s on the Studio, cleaner than LaMa). Codes: 422 `no_people`, `people_unavailable` (no helper: paint over the person with `erase`), `people_required`.
The other non-generative operations (`remove_background`, `erase`, `upscale`, `resize`, `depth`) are unchanged.
MAKE-CLEARER-2026-11-13 addition (additive), `restore` on `POST /v1/images/edits` (field `scale`: 1, the default, repairs at the picture's own size, 2 doubles it; `seed`, `timeout_ms`): SeedVR2 3B
through the picture engine's worker (mflux 0.25.0, low-RAM mode, one diffusion step), the Best level of Make clearer. It is generative: it redraws fine detail and can shift a face or a hand, so
the caller (Home) decides what to keep. It answers like an edit (`mode: "restore"`, `model: "seedvr2-3b"`) and queues behind other picture jobs. Limits: 2 megapixels of output and 2048 px on a side
(413 `too_large`, with the sentence). Without its two weight files (7.3 GB, Apache-2.0, component `seedvr2-3b`, optional, recommended from the 64 GB tier) it answers 503 `not_installed` ("An admin can add it in
Settings, AI & models"). `GET /stack/v1/image-tools` lists `restore` in `operations` only when both files are installed and verified and the picture engine runs on this computer. Measured on the Studio
(2026-11-13): 512 px 5.7 s with the weights loading, 3.0 s on the next picture, macOS peak footprint 9.84 GB; 1408 px (2 megapixels, the ceiling) 24 s, 10.05 GB (MLX peak 11.4 GB; the governor holds 12 GB); the default (not low-RAM) mode peaks at 36.7 GB.
MAKER-A addition, `clip_track` (internal, not on the `/v1/images/edits` upload route; the Stack's own jobs call `imageTools.run({ operation: "clip_track", image: <rest picture PNG>, params })`). It finds where the head went in every frame of a clip, the way the demo's `track.json` is made: multi-scale ECC (`cv2.findTransformECC` at scales 4, 2 and 1, rigid first, then an affine refinement whose isotropic scale is clamped), each frame started from the previous frame's transform, the one before it and the identity, keeping the best correlation. The picture compared is grey, with transparent pixels and the optional mouth `hole` set to mid grey and a sigma 1.5 blur. `params`: `frames_dir` (a folder of PNG frames the caller wrote, sorted by name, each the rest picture's size; required), `scale_clamp` (default 0.02), `confidence` (default 0.5), `box` (`[x0, y0, x1, y1]` to track inside, default the whole picture), `hole` (`[x0, y0, x1, y1]` to ignore). Answer: `track{ m, res, cc, low, frames }`, where `m` holds one `[a, b, tx, c, d, ty]` per frame (the 2x3 affine mapping rest-picture pixels to that frame's pixels), `res` the mean absolute grey difference left after the warp (brightness-centred, inside the opaque area), `cc` the correlation, and `low` the frame numbers under `confidence`; no picture is written. Limits: 300 frames, 4 megapixels. Codes: 422 `frames_required` (no folder or no PNG files: write the frames and say where), `size_mismatch`, `bad_params`; 413 `too_large`. It needs no model, only OpenCV and NumPy from the pinned image-tools environment.
MAKER-C additions, `emotion_bake` and `pack_assemble` (internal like `clip_track`: not on the upload route; the answer is a report in `result.data`, no picture comes back; both need only OpenCV, NumPy and Pillow from the pinned image-tools environment, no model).
`emotion_bake` (`image` is the rest picture, a PNG with alpha) builds the four upper-face emotion layers of a companion pack from the eye landmarks as the face detector returns them and the edit pictures the caller made earlier through the image edit route (this op calls no engine). `params`: `landmarks` (`{ leftEye, rightEye }`, each a list of `[x, y]` points in rest-picture pixels; required), `poses` (`{ angry|excited|alarmed|sad: [path, ...] }`, one or two PNG edit pictures per kind at the rest picture's size; a kind in `kinds` without one is refused), `out_dir` (required; the folder written), `kinds` (default all four), `strength` (default 0.65, the residual strength and the share of the pose's brow travel a calibrated flow aims for), `calibrate` (default false: the demo's hand-fitted brow blobs are used as they are; true scales each flow toward `strength` of the pose picture's measured brow travel, clamped to 0.5 to 2). Per kind it writes `<kind>.flow.bin` (int16 pairs, x64, over the region in `meta.json`) and `<kind>.png` (the signed residual, RGB = 128 + residual / 2, alpha = the soft eye and brow mask); it also writes `meta.json` (the demo's format: region, mid, eyeY, u, browY, centres, ring, flowScale, per-kind strength, peak flow, residual peak and ease) and `report.json`. Answer `data{ ok_all, region, kinds{ <kind>{ browTravelPx{ "w0.5", w1 }, poseBrowTravelPx, flowToPoseRatio, gain, eyeOpenChangePx[left, right], monotone, maxStepPx, symmetryPx, foldMargin, ok, reasons[] } } }`. Brow travel is read from the flow along the brow band at 21 weights from 0 to 1 (px, + is down); `ok` needs a travel of at least 1 px, a monotone brow, no step of 3 px or more between neighbouring weights, and left and right within 1.5 px; `foldMargin` (smallest Jacobian determinant of the warp) and `poseBrowTravelPx` (an edge-based estimate that is unreliable on cartoon brows) are reported, not enforced. Codes: 422 `pose_missing`, `landmarks_required`, `bad_landmarks` (the eyes are tiny or the brow and eye block falls outside the picture), `size_mismatch`, `bad_params`; 413 `too_large`.
`pack_assemble` (`image` is the rest picture, used when the staging folder has no `rest.png`) turns a staging folder into a companion pack. `params`: `staging` (`clips/<name>.mp4` and `.track.json` (and `.phone.mp4` when the descriptor declares a phone tile), `mouth/calm` and optional `mouth/shout` (`atlas.png`, `meta.json`, optional `alpha.png`, `flow.bin`), optional `head/` (`flow.bin`, `weight.png`, `meta.json`), optional `eyes/` (`closed`, `half`, `ref`, `ring` PNGs and `meta.json`), `emotion/` as `emotion_bake` writes it), `out_dir` (replaced), `descriptor` (`id`, `name`, `provenance{ source, maker?, makerVersion?, created? }`, `tile?`, `life?` gains, `mouth{ anchor{ x, y, w, h } }`, `states?` to override the clip names per state). Mouth atlases and emotion pictures become lossy WebP (quality 92, alpha quality 100, method 6; the quality steps to 95, 98 and then lossless when a picture is under 38 dB, and every lossy file is checked for exact alpha and PSNR), other pictures lossless WebP when pixel-identical and smaller, every flow zlib level 9 as `.z`, and `pack.json` is written for the `CompanionPack` schema with `budget.bytes` set to the desktop total plus 16 KiB. A clip whose bytes repeat another state's clip is stored once. Over the 12,582,912-byte desktop budget the call is refused with `over_budget`, naming the five largest files; nothing is cut silently. A loader check then confirms every named file exists and decodes, flows inflate to whole int16 pairs, and each clip's frame count (read with OpenCV) equals its track length. Answer `data.pack{ id, desktopBytes, phoneBytes, budgetBytes, files, lossyChecks[] }`, and `build-report.json` in the pack folder. Codes: 422 `frames_required` (no staging folder), `staging_incomplete`, `clip_mismatch`, `loader_check`, `bad_params`; 413 `over_budget`. Phone twins are not made here (that needs a video encoder): a descriptor with a phone tile and a missing twin is `staging_incomplete`.

MAKER-B addition, `shapes_bake` (internal, like `clip_track`: not on the upload route, no job kind, no model; the Stack's own jobs call `imageTools.run({ operation: "shapes_bake", image: <rest picture PNG>, params })`). It bakes the photo mouth for the companion pack player from the engine's whole-face letter frames (the `POST /v1/images/talk-frames` PNGs written to a folder), the way the demo man's mouth was built, with every distance placed from the rest picture's face landmarks (no pixel coordinates from the demo; its constants are scaled by face height / 179.875). Per set (`calm` and `shout`): each letter frame B to H is registered to the rest picture (the nose drift undone rigidly, then a vertical shift that is 0 at the nose base and full from the upper lip down, so the upper lip stays on the rest picture's row and the jaw opens downward from it), its skin tone matched to the rest in Lab on a lower-face band, its teeth and mouth cavity toned and its render sharpened; the live video's own tall lower-face region (nose base to below the chin, cheeks, ear fronts) is then displaced by baked DIS optical-flow fields (rest to shape, clamped, smoothed away from the lips, scaled per letter, stored half size as int16 pairs at scale 64) under a weight map (0 toward the eyes, the nose tip mostly fixed, 1 to the jaw line, tapered at the region edge, 0 outside the silhouette); the lips, teeth and cavity come from the baked tile (RGBA, the lip polygon as alpha) and the 56 letter pairs times 4 in-between times 0.2, 0.4, 0.6 and 0.8 are baked by flow between the tiles. The jaw is not displaced: with `chin_hold` (default true) the weight fades to 0 over the last 0.25 of the face height above the chin line, and the report says what the chin and neck would have moved without it. `params`: `frames_dir` (a folder with a `calm` and/or `shout` subfolder, each holding `B.png` to `H.png` or `full-B.png` to `full-H.png` at the rest picture's size; B to F are required, G repeats B and H repeats C when not made; required), `output_dir` (required), `landmarks` (required: `{ rest: L, calm: { B: L, ... }, shout: { ... } }` where L is `{ outerLips, innerLips, nose }` as `[x, y]` picture pixels, and the rest's L also carries `contour`, the face outline from the eye line to the chin; the TALK-06 route does not return landmarks, so the caller finds them with the licence-clean detector), `sets` (default the subfolders present), `region` and `tile` (`[x, y, w, h]` overrides), `flow_scale` (per-letter strength), `sharp_amt` (1.6), `grain` (5), `taper` (true), `chin_hold` (true), `chin_hold_ramp` (0.25), `chin_limit_px` (1.5, in a 480 px wide picture). Output: `<output_dir>/<set>/` with `atlas.png` (RGBA, 10 columns, 8 letter tiles then the 256 baked in-between slots: 27 rows for the demo's 108 px tiles; the pack builder converts it to WebP), `weight.png`, `samples.png`, `rest.png`, `flow.bin` (the pack builder deflates it) and `meta.json` with exactly the demo's keys (`tx`, `ty`, `tw`, `th`, `cols`, `base`, `ts`, `nt`, `region`, `flowHalf`, `flowScale`, `letters`), plus `<output_dir>/report.json`, which is also the answer: `shapes{ ok, reasons[], picture, face_height_px, region, tile, sets{ calm, shout } }`, each set with per-letter `opening_pct` (inner-lip gap, percent of face height, from the registered landmarks), `teeth_pct`, `upper_lip_error_pct`, the raw drift, `chin_px` and `neck_px` (peak displacement in a 480 px wide picture), `min_jacobian`, and the set's validators: widest opening 2 to 6.5 percent calm (the reference D is 6.2) and 12 to 19 percent shout, upper lip within 1 percent of the face height, chin and neck under `chin_limit_px`, and a face warp that does not fold over itself (smallest local area ratio around the lips above 0.05). `ok` is false and `reasons` say what to change when one fails; the files are still written. Limits: 4 megapixels. Codes: 422 `frames_required` (no folder, a missing set or a missing letter B to F: make the frames and say where), `landmarks_required` (a frame or the rest picture has no usable landmarks), `size_mismatch`, `bad_params`; 413 `too_large`. It needs no model, only OpenCV and NumPy from the pinned image-tools environment, and the engine's frames come from files: the op never starts LivePortrait.

MAKER-F addition, `shapes_bake` with `path: "stylised"` (cartoon and clay characters; no landmarks, no model). `params`: `path: "stylised"`, `frames_dir` (a `calm` and/or `shout` folder of whole-picture shape pictures `B.png` to `H.png`, or `full-B.png` and so on; B to F required, G repeats B and H repeats C), `output_dir`, `mouth_box` [x, y, w, h] (the tall lower-face tile, wholly inside the picture; the chin and neck outside it stay the clip's, the jaw is never displaced), optional `face_height_px` (eye line to chin, default 1.1 box heights), `sets`, and the demo's tuning: `flow_sigma` (default 1 px at the 198 px demo tile, scaled by box height), `amp` (default 1), `prepull` ({letter: 0 to 1}), `fg_erode` (5) and `fg_sigma` (1.5) for the silhouette fringe, `feather`, `alpha_radii` ([0.353, 0.378] of the box), `chin_fade` [row0, row1], `key_green`, `dark_fraction` (0.45). Each shape is registered to the rest picture by sub-pixel translation on the part of the tile outside the mouth (the nose or cheek anchor; the drift is reported), green-screen colour at the edges is replaced by the nearest picture colour, tone is matched to the rest on a band inside the tile's soft edge, then the 8 letters and the 224 in-between tiles (56 ordered pairs x 4 steps, flow baked in) are written into one atlas of 10 columns by 27 rows (`cols * tw` by `ceil(264 / cols) * th`). Files per set: `atlas.png` (RGB), `alpha.png` (the soft ellipse times the eroded silhouette), `rest.png`, `meta.json` with exactly the cartoon pack keys `tw, th, cols, box, letters, ts, base` (no `flowHalf`, `flowScale` or `flow.bin`), and `report.json` beside the sets. The report says `ok`, `reasons`, per letter `opening_px` and `opening_pct`, `rest_line_pct`, `edge_alpha_max` (the tile border alpha, must be under 0.01: no seam) and `max_inbetween_step` (largest mean grey change between consecutive in-between tiles, must be under 30: no pop). Opening measure: the tallest unbroken vertical run of dark pixels (grey under 0.45 of the rest's median grey inside the mouth ellipse) in the dark blob covering the tile's middle, within the middle half of its width, in percent of `face_height_px`. Validators: calm widest 2 to 16 percent, shout widest 12 to 40 (measured on the real demo sets with face heights clay 225 px and pixar 205 px: clay calm 13.8, pixar calm 11.7, clay shout 14.7, pixar shout 32.2). Rebuilding the clay calm set from `assets/clay/shapes2` gives the pack's atlas size (2860x5346), identical meta, and 40 dB (letters) and 35 dB (in-betweens) PSNR inside the visible alpha against the pack atlas.

`segment` uses the optional SAM 2.1 small component to return one still-picture mask (single-channel PNG, 255 inside the selected thing, 0 outside) and its `area` fraction. Send `prompt` as JSON in the multipart form: `{ "box": [x0,y0,x1,y1], "points": [{"x": 12, "y": 24, "label": 1}] }`; either a box or at least one positive point is required, with at most 16 positive or negative points. Coordinates are pixels in the picture. Inputs are limited to 12 megapixels and 4096 pixels on the long side. One call loads SAM on demand (about 10 seconds cold); warm worker reuse is not included yet. Masks use the same video-class memory admission, and refusals reuse the cutout model-missing, memory and unexpected-failure sentences. The component adds no download when already installed.

**One LoRA library (STACK-LORAS-01).** Pictures and video share one store, `data/loras/manifest.json` (a record has `media`: `picture` or `video`, `disk_id`, `status`
`ready`, `drive_missing`, `installing` or `failed`, `removed_at`/`trash_until`, and `home`, the spec `Lora` record Home sent). The first read after an upgrade merges the two old
manifests (`data/images/loras`, `data/video/loras`) in by id, idempotently; files stay where they are (a file on another drive is at `<drive>/loras/<id>.safetensors`) and the old
manifests are left untouched as a backup. Routes (`/stack/v1/loras`, same guard as every `/stack/v1` route): `GET /` (`?removed=true` lists the trash, `?media=`); `PATCH /{id}`
(name, `classification`, `strength_default`, `trigger_words`, `source_url`, `description`, `kind`; `classification` is the nsfw tag (`adult-only` means nsfw) and a Stack admin, or Home calling with its token, may set or lower it directly with no ticket; `availability_who` (`admins`, `adults` or `people`) is written to `home.availability.who`; `home_patch` carries the fields only Home reads, `allow_suggesting`, `trigger_position`, `positive_addins`, `negative_addins`, `avoid_as_positive` and `strength {min, default, max}`, into the record's `home` part, and any other key is refused with 422 `bad_home_patch`); `DELETE /{id}` (the trash for 30 days; `?purge=true` deletes now);
`POST /{id}/restore`; `POST /{id}/move` `{ disk_id }` (a `lora.move` job: copy, check the sha256, switch the record, delete the original); `POST /import` `{ items: [{ lora, preview? }] }`
(Home's records and previews, idempotent by id, never creates, never deletes, never lowers an audience; each result is `imported`, `unchanged`, `missing_file`, `conflict` or `invalid`);
`POST /install` `{ media, source, url, name, disk_id?, audience?, ... }` (an `image.lora.install` or `video.lora.install` job; refused 403 `licence_not_accepted` until the one global licence
accept is made; the saved site key is used, never sent by the caller); `GET /sources`, `PUT /sources/{site}/key` (a token is stored encrypted and never returned) and
`GET /sources/{site}/search?q=` (Hugging Face and Civitai search with an `audience_hint` from the site's own fields); `GET /{id}/preview` (the preview picture from `data/loras/previews`, else 404 `no_preview`; the admin page's Styles screen and Home's Styles tab use it). The second fence: a request naming an adult-only LoRA must
carry the `adult` audience, and an unknown, trashed or unreadable id counts as adult-only (`lora_not_allowed`, `unknown_lora`); a LoRA on a drive that is not connected is refused
`drive_missing` with the drive's name. A drive that holds a style cannot be removed. The per-media routes below stay for generation and older callers.
The nsfw tag (owner decision 2026-11-26): the Stack does not know users. Every record carries `classification` (`adult-only` means nsfw; the spec `Lora` audience values are unchanged, so no new tag) and `classification_origin` (`site`, `admin` or null for a record from before it). An install asks the download site: Civitai's model `nsfw` flag and version `nsfwLevel` above 1, or Hugging Face's `not-for-all-audiences` tag. A site that flags the style nsfw tags it nsfw (origin `site`); a site that answers without flagging leaves it all-ages (origin `site`); a failed lookup or a missing flag leaves it untagged, all-ages with no origin (`classification_origin` null), because not having been checked is never by itself a reason to mark a style (rule C11, Jesse 2026-11-26). The file-metadata word scan still raises any style to nsfw. A caller may raise the tag at install, never lower it. A later PATCH of `classification` sets the origin to `admin`. Home reads the tag and applies its own rules (age, surface, adult lock); when a Home admin lowers a style, Home checks its own adult-lock ticket and then calls this PATCH with its token. The Stack keeps only the request fence below. There is no ticket check, callback URL or `STACK_HOME_CALLBACK_URL` setting any more.

**LoRA library.** `data/images/loras/` holds one `.safetensors` per record (named by its sha256) and `manifest.json`: `GET /stack/v1/image/loras`;
`POST /stack/v1/image/loras` (multipart: `file`, or `path` for a file already on the Stack's computer; `name`, `licence`, `licence_acknowledged`,
`source_url`, `classification`, `strength_default`, `trigger_words`, `added_by`); `POST /stack/v1/image/loras/install` (JSON `{ url, name, licence?,
... }`: a `huggingface.co` file link only, fetched by an install job, hashed on arrival, the repository's licence and tags read from the Hub; the job's
`result.lora` is the record, a failed job's `reason` starts with the code); `PATCH` and `DELETE /stack/v1/image/loras/{id}`. The id is `lora-` and the first
16 hex of the sha256. The base model (`flux2-klein-4b` or `z-image-turbo`) is read from the tensors; an SDXL-family file (SDXL, Pony, Illustrious, NoobAI), a FLUX.1 or Chroma file declared in its header, or a Wan file is refused 422 `wrong_base_model`
and says where it belongs. Open licences import as is; any other needs `licence_acknowledged=true`. `classification` defaults to `adult-only` (uncertain means
adult-only); a file whose own metadata, name, tags or trigger words name adult content is adult-only whatever is asked. Refused outright (422
`lora_refused`, no setting lifts it): a file that names a child or a minor in a sexual context. A file that names a real person or a public figure is added
(classed adult-only). The word lists are a tripwire in
`lib/media/loraLibrary.ts`, not a judgement of the pictures. **Who may use which LoRA is Home's rule**: the request names the ids it may apply and
`audience` is a second lock (an `all-ages` request naming an `adult-only` LoRA is 422 `lora_not_allowed`). The video library (`video/loras.ts`) keeps its
own file; both read the same safetensors header.

`GET /stack/v1/image` returns `{ image: { state, phase, available, code, reason, tier, default_model, models: [{ id, family, label, licence, installed,
default, loras, edit, steps_default, peak_gb, warm_seconds, available, quantize, install }], loras_supported, lora_count, edit: { generative, masked, model },
limits, negative_prompt, idle_unload_s, memory, worker, environment, install } }`: `state` is `unsupported`, `off` (under 32 GB), `not-installed`,
`needs-setup`, `building`, `idle` (worker loaded) or `running`. `POST /stack/v1/image/install` (`{ family? }`) is one job: it downloads every pinned file of
the family, then builds the environment; a second call joins it. `POST /stack/v1/engines/image-gen/install` builds only the environment. The `image` role in
`GET /stack/v1/roles` follows the service when a family is installed: `notInstalled`, `installed`, `loaded` (the worker is up), `ready` (a picture finished
in the last hour).

## Hosted browser address suggestions (2026-11-30)

`GET /stack/v1/browser/sessions/{id}/suggest?q=text` returns `{ suggestions: [{ address, title?, kind: "visited" | "site" }] }`, at most 8: pages this browser visited that match `q` (most visited first), then well known sites. The Stack records an address once a page has finished loading, as `scheme://host/path` only (no query string, no fragment, which can hold tokens) with the page title and a visit count, at most 500 per list. A session opened with a saved sign-in (`profile`) keeps its list in `stack.db` (table `browser_history`) under that profile and it is deleted with the profile; any other session keeps its list in memory and it ends with the Stack process. Titles are page-controlled text and are shown, never run. Nothing leaves the machine. `GET /stack/v1/browser/sessions/suggest?q=text` is the same answer with no session (a blank new tab): well known sites only, since a visited list belongs to a session.

`GET /stack/v1/browser/sessions/suggest?q=text&profile=name` is the same list with no session open yet (a blank new tab): the named saved sign-in's visited pages first (`profile` is optional; an unknown name simply has none), then the well known sites.

## Hosted browser clipboard bridge (2026-11-30)

Two more messages on the viewer websocket, both only while the person holds control and the socket carries a credential (the same gate as pointer and keys), so an agent's turn can neither put text in nor read a selection out. Client to Stack: `{t:"paste",text}` inserts the person's clipboard text into the focused field in one insertion (CDP `Input.insertText`; 1 to 16,000 characters, anything longer is refused, never cut), and `{t:"copy",id}` or `{t:"cut",id}` asks for the page's current selection. Stack to that client only: `{t:"clip",id,text}` with the same id (empty when nothing is selected). A selection inside a field is that field's own text; a password field is never read; `cut` removes the selection only when it sits in an editable field. The text is never stored or logged (a test greps the log). Home's relay passes these kinds (its own caps match) and the kit page reads the clipboard only in the browser's own paste event and writes it only after an answer to a copy it asked for.

## Hosted browser viewer stream (capture, 2026-11-30)

`GET /stack/v1/browser/sessions/{id}/stream` is the viewer websocket. Binary frames: `0x56` video (flags byte, bit 0 = key frame; sequence uint32; capture time float64 ms; H.264 Annex B access unit) and `0x41` audio (capture time float64 ms; one 20 ms Opus packet). Both stamps are on one clock, so a client plays sound and picture against that clock (the audio context clock while sound plays). Client to Stack JSON: `{t:"video",on}`, `{t:"audio",on}`, `{t:"keyframe"}`, input and resize. Stack to client JSON: `{t:"video",state:"on"|"off"|"restart"|"unavailable",reason?}` and `{t:"audio",state:"on"|"off"|"unavailable"}`. On `restart` the client drops its decoder state and waits for the next key frame. Pictures are real-screen captures at 30 a second (cap 8 Mbit); there is no JPEG path. Home relays frames unchanged.

## MCP command (BROWSER-06, 2026-11-30)

`bun run backend/src/mcp/browserMcp.ts` starts a local MCP server (`maipai-stack-browser`) over stdio: JSON-RPC 2.0, one message per line in and out, nothing but protocol on stdout. It is a separate program the person runs; the Stack process holds no MCP server. The MCP client spawns it with `MAIPAI_STACK_URL` (default `http://127.0.0.1:8770`) and `MAIPAI_STACK_APP_KEY`, an app key made on the admin page (Connections, App keys) with the browser scope. No key, or one that does not start with `mpk_`, and it writes what to do to stderr and exits 1 before reading stdin; HTTP errors from the Stack come back as tool errors carrying the Stack's own message. Every call is a plain `fetch` to `/stack/v1/browser/sessions...` with `Authorization: Bearer <key>`. Tools: `browser_list`, `browser_open {url?, profile?}` (starts a session named `mcp-...`, then goes to the address when given), `browser_goto {id,url}`, `browser_snapshot {id}`, `browser_extract {id}`, `browser_screenshot {id}` (an MCP image block, base64 PNG), `browser_act {id,action}` (the action passes through as the act route's body) and `browser_close {id}`. Page text comes back as text content only and is never logged. Tests: `backend/tests/browserMcp.test.ts`.

### What runs the actions (BROWSER-25)

`click`, `type`, `select`, `press`, `scroll` and `snapshot` run on Playwright (`playwright-core`, Apache-2.0), attached to the session's Chromium over a loopback relay inside the Stack; the viewer, downloads, profiles and the screen capture are unchanged. What an agent sees:

- Every action waits up to 8 seconds for its element to be there, visible, enabled and still before it acts. A hidden, disabled, covered or gone element is a `409` with code `stale_ref` and words saying to take a new snapshot.
- The snapshot is Playwright's text tree. Refs look like `e12`, or `f1e3` for something inside an iframe. Open shadow roots are included. A ref belongs to the latest snapshot.
- `type` replaces the field's value, as a person pasting would; with `submit` it then presses Enter. `select` takes an option's value or its label.
- `press` takes a key or a combination such as `Control+k`.
- A page's `alert` is accepted, a `confirm` or `prompt` is dismissed (the page sees "no"), so a dialog never freezes the session.
- No file upload: it would need a file on the Stack's disk, which a session never gets.

### Connect an agent to the browser (about 2 minutes)

1. On the admin page, open Connections, App keys. Make a key named for the agent with the Browser scope. Copy it; it is shown once.
2. Put it in the agent's MCP settings. For Claude Code, from any folder:

```bash
claude mcp add maipai-browser -e MAIPAI_STACK_APP_KEY=mpk_YOUR_KEY -- bun run /path/to/stack/backend/src/mcp/browserMcp.ts
```

   For another MCP client, the same three parts go in its config: command `bun`, arguments `run /path/to/stack/backend/src/mcp/browserMcp.ts`, and the environment variable `MAIPAI_STACK_APP_KEY`. Set `MAIPAI_STACK_URL` only when the Stack is not on `http://127.0.0.1:8770`.
3. Ask the agent to open a page. The page appears in the Browser app, where you can watch it.

Signing in and CAPTCHA checks: the agent never types a password or solves, bypasses or works around a CAPTCHA or bot check. `profile` on `browser_open` names saved sign-in state, and `allow_hosts` must include the sites that profile may visit. After a person signs in or completes a check, closing the session saves site cookies and local storage to that profile for later sessions. The Stack detects reCAPTCHA, hCaptcha, Turnstile and common human-check interstitial markers after navigation and agent actions. It returns 409 `captcha_needs_person` with the reason “This site wants you to prove you are a person” and an instruction to stop without retrying. The user presses **Take over** in the Browser page, completes the check, then presses **Give back**. The Stack clears its CAPTCHA resting mark only when the current page no longer shows the challenge. `browser.needs_person` opens once for a hand-off and closes on Give back or session close; Home can bridge this event to its notification system. A profile helps the next session reuse site cookies after a person completes the check.

## Operator notifications (NOTIFY-01, 2026-12-01)

The Stack tells its own admin about itself; it knows no other recipient (Home keeps delivery to people). Routes, all under
`/stack/v1/notify` and admin only (an app key is refused): `GET|POST /notifiers`, `PATCH|DELETE /notifiers/{id}`,
`POST /notifiers/{id}/test`, `GET /catalog`, `GET /inbox`, `GET /inbox/summary`, `POST /inbox/read`, `GET /log`. A secret is write-only
(`secret_set` in every reply). The log keeps no message body. Switches are settings: `stack.notify.event.<id>` (a hyphen in an id is
an underscore in the key), `stack.notify.quiet_from`, `stack.notify.quiet_to`, `stack.notify.digest_time`, `stack.notify.repeat_critical`.
The catalog is generated in [notifications.md](notifications.md). Retries run at 30 seconds, 2 minutes and 10 minutes after the first
failure; the sent log records at most 3 attempts per message.
The service wall can count a TLS tunnel when it opens, but it cannot see the requests, statuses or bodies carried inside that connection. Each CONNECT counts once; block signals inside a tunnel come from the child program's messages.


`POST /skips` takes `{ video, opaque_key, sponsorblock?, dearrow?, dislikes?, egress? }`. `opaque_key` is Home's local cache partition key and is never sent upstream or logged. All three switches default to false; with all off the Stack sends no requests. The reply is `{ segments, branding, dislikes }`, with disabled or unavailable services represented by empty/null values. This write uses the same Home-token authentication as the other YouTube POST routes.

## YouTube browsing (YT-SEARCH-01)

YouTube routing uses the shared egress rules with three purposes: `youtube` for a person’s read, `youtube.save` for a save or download, and `youtube.check` for a background channel check. Saves and checks are background work even when a person starts the save. The Stack selects one exit for a job; a relay session keeps that exit for captions, storyboard, ranges and HLS. Person API reads never wait for background pacing. `GET /stack/v1/youtube/exits` reads local exit state and effective purpose rules with the same access as egress route reads; route changes use the ordinary egress rules API.

All routes are `POST /stack/v1/youtube/{search|channel|playlist|comments|related|image}` and use the same Home-token write authentication as `/sessions`. Browse bodies accept `audience` (`"adult"|"child"`, default `"child"`), optional opaque `continuation`, and optional named `egress`.

- `/search`: `{ query: string (1..200), filter?: "all"|"video"|"short"|"playlist"|"channel" (default "all"), safe?: "strict"|"off" (default "strict"), audience?, continuation?, egress? }` -> `{ items: Item[], continuation? }`. Filters map to InnerTube params `EgIQAQ==`, `EgIQCQ==`, `EgIQAw==`, and `EgIQAg==` for video, short, playlist and channel. Strict mode asks youtubei.js to enable its safety mode in the request context. The Stack can prove the setting was sent, but cannot prove how YouTube applies it to results.
- `/channel`: `{ id: "UC" plus 22 characters, tab?: "videos"|"shorts"|"playlists"|"live" (default "videos"), audience?, continuation?, egress? }` -> `{ header: { id?, title?, description?, handle?, subscribers?, has_art: boolean }, items, continuation? }`.
- `/playlist`: `{ id: string, audience?, continuation?, egress? }` -> `{ items, continuation? }`.
- `/comments`: `{ video: 11-character video id, audience?, continuation?, egress? }` -> `{ items: [{ id, type: "comment", author?, text? }], continuation? }`. The first request follows the comment-section token once and returns the first comments page.
- `/related`: `{ video: 11-character video id, audience?, continuation?, egress? }` -> `{ items, continuation?, altered? }`; comment rows are removed. On a first watch-page response, `altered` is true when its structured-description “how this was made” section is headed “Altered or synthetic content”, and false when that section is absent or has another header. Continuation replies and non-watch-page replies omit `altered`.
- `/image`: `{ kind: "video"|"channel", id, egress? }` -> image bytes with the upstream image content type. Video ids resolve to the YouTube `mqdefault.jpg` picture. Channel ids must have an avatar address previously observed in a channel or search reply. Callers cannot supply an address. Fetching is on demand through the `youtube` egress purpose; HTTPS picture hosts are limited to `ytimg.com`, `ggpht.com`, `googleusercontent.com` and `youtube.com`. Pictures are cached below the Stack data directory, limited to 2 MiB each and 256 MiB total with least-recently-used eviction. Unknown pictures return `404 { error, code: "not_found" }`.

- `/suggest`: `{ query: string (1..100), audience?, egress? }` -> `{ suggestions: string[] }` (at most 8). Read from `suggestqueries-clients6.youtube.com` through the same limiter and route. A `child` audience gets an empty list and nothing is sent.
- `/discover`: `{ kind: "popular"|"trending", audience?, egress? }` -> `{ items: Item[] }`, videos only, no Shorts: the most viewed of the week (`popular`) or of the day (`trending`), since YouTube has no trending page to read. A `child` audience gets an empty list and nothing is sent.

A parsed `Item` retains its existing fields and may also contain `channel_id`, `thumbnails`, `short: true`, `views`, `published`, or `subscribers`. These count and date strings come only from the response already read; video rows use the available view count and published-time text, while channel rows expose subscriber text. YouTube read failures return the reader error code: age, geo, gone, live, refused, sign_in and other non-transient read errors use 422; transient failures use 503. Egress limiter refusals retain their limiter status and code.

## YouTube Music (YTM-READ-01)

Call `POST /stack/v1/youtube/music/search` with a song query or
`POST /stack/v1/youtube/music/radio` with an 11-character video id. Both
return playable video ids and track metadata; radio also returns a
continuation token for the next page. Child audience requests enable the
music safety mode and remove tracks marked explicit. These person-opened
reads use the shared YouTube egress route and limiter and contact only
`music.youtube.com` and `youtubei.googleapis.com`.

`POST /stack/v1/youtube/music/artist` takes an artist id (`UC...`) and answers
`name`, `about`, `songs` (the artist's top songs) and `albums` (id, title, year,
explicit). `POST /stack/v1/youtube/music/album` takes an album id (`MPREb_...`)
and answers `title`, `artist`, `year` and `tracks`. Search rows carry
`artist_id` and `album_id` when the reply names them. A child audience gets no
explicit song or album and no `about` text. Neither read returns a picture or
playback address.

`POST /stack/v1/youtube/music/explore` takes `{ audience?, egress? }` and
returns `{ genres: [{ id, title }], songs }` with charting songs.
`POST /stack/v1/youtube/music/genre` takes `{ id, audience?, egress? }` and
returns `{ title, songs }`; genre pages that link to a playlist read that
playlist's tracks with one additional browse request at most. Child reads
enable music safety mode and remove explicit tracks. Neither response includes
a picture or playback address.
