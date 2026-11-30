# Hosted browser for people and agents (plan, 2026-11-28)

Status: plan only, nothing built. Asked by Jesse 2026-11-28: a hosted Chromium that a person
can watch and use through a VPN route, and that agents can drive too. Depends on
[egress-routes-2026-11-28.md](egress-routes-2026-11-28.md), slices EGRESS-03 (rules) and
EGRESS-04 (the relay). Reviewed against the code the same day; corrections are listed under
"What the review changed". Not owner-approved: it adds the Stack's first interactive surface,
which the Limits section forbids today.

## Bottom line

1. **One session, two clients.** The Stack runs a real Chromium and calls it a browser
   session. A person watches and drives it through a viewer. An agent drives the same session
   through an API. One of them holds control at a time. An agent that meets a sign-in page
   stops and hands the session to a person, then continues after the person hands it back.
   Nothing here solves a CAPTCHA, and after a CAPTCHA or a block the agent may not continue
   on that site in that session (the org third-party rules: never retry through a block).
2. **No iframe problem.** Sites block being framed (`X-Frame-Options`, `frame-ancestors`).
   The hosted browser loads each site as a normal top-level visit, so nothing is framed. No
   rewriting proxy, nothing that works around a site's protections.
3. **Run it in the sandbox service we already have.** `lib/sandbox.ts` starts a small Linux
   machine through Apple's `container` CLI on a host-only network, behind a network lock
   loaded inside the machine. The browser is a second kind of machine on that service. Its
   only way out is the egress relay, so a session cannot reach the home network and always
   leaves through the route chosen for it.
4. **The Stack stays anonymous.** A session has an opaque id and a route. Who may open one,
   which person owns it and what an agent may do on it are Home's rules.
5. **On by default, idle until used (Owner-approved: 2026-11-29, Jesse in chat).** `stack.browser.enabled` is on by default. Nothing starts until a session
   is opened and the image is built or fetched only then. A household can switch it off.

## What the code does today (verified 2026-11-28)

| Fact | Evidence | What it means here |
|---|---|---|
| The machine accepts no incoming connection. | `backend/sandbox/sandbox-entry.sh`: one nftables `inet` table, input and output default drop, loopback and replies allowed, one rule for the gateway address on listed TCP ports. | The Stack cannot dial Chromium's debugging port. The machine must dial out (see "Control channel"). |
| The lock covers IPv4 and IPv6, and there is no resolver. | Same file (`inet` family, policy drop) and `--no-dns` in `lib/sandbox.ts`. | Names resolve only at the relay. UDP is dropped, so QUIC and WebRTC media cannot leave. |
| The lock was proven by hand for four of five checks. | Home's `docs/reports/code-sandbox-spike-2026-11-21.md`, Apple `container` 1.7.1: no other hub port, no home-network device, no internet by raw address, no name lookup; root cannot undo the lock once the rights are dropped. | Check 5, a host off the list through the proxy, was not run. No IPv6 probe was run. Both are in BROWSER-02. |
| A machine starts in about half a second. | Same report, one run, image already unpacked. | Chromium's own start is extra and unmeasured. |
| Every sandbox needs a workspace folder. | `SandboxService.create` calls `checkWorkspace`. | A browser machine has no workspace, so the service needs a kind that mounts none. |
| Sandboxes live in memory only. | `entries` is a `Map`; nothing reads the `maipai.sandbox=1` label at start. | A Stack restart leaves machines running and untracked. Browser machines need a sweep at start. The same gap exists for code sandboxes and is noted for `CODE-SANDBOX-01`. |
| Memory admission for sandboxes is not built. | A `TODO` at the top of `lib/sandbox.ts`. Each machine gets `--memory` (1 to 16 GB, 4 by default). | "Memory from the governor" is work in this plan, not something to reuse. |
| The image is Alpine 3.22 with every setuid bit removed, and its base is not pinned by digest. | `backend/sandbox/Containerfile` (`TODO-PIN`). | Chromium's setuid helper cannot be used. The browser needs its own image, pinned before release. |
| The runtime is Mac only. | `realRunner` calls `/opt/homebrew/bin/container`. | No hosted browser on the robot's Linux box until another runtime is chosen. |
| A person's browser cannot reach the Stack. | The Stack listens on loopback. Home's design note `stack-hosted-ui-2026-11-25.md` states it, and records Home's page policy as `frame-src 'none'` and `connect-src 'self'`. | Home cannot frame a Stack page. The viewer reaches a person through Home's own relay. |
| The Stack offers no MCP server and calls none. | `lib/connections.ts`: "Records only." No MCP library in `package.json`. | An MCP surface is new, not an extension of something that exists. |
| The event and health-fix lists are closed. | `@maipai/spec` `stack-event.ts` and `health-item.ts`. | A "needs a person" event is a spec change first. |

## Why agents want it

- A plain text fetch (Home's page reads today, `page.fetch` in the egress plan) covers
  articles and APIs. It fails on pages that need scripts, a sign-in, a form or a click-through.
- Local models do better on a compact text snapshot of a page than on screenshots. The
  accessibility tree is that snapshot. The picture reader role (`PICTURE_READER_ROLE`) can
  read a screenshot when the text is not enough.
- A person can watch an agent work, stop it, or take over. That is the main safety control.

## Session model

A session is run-time state, like a sandbox. It is not a stored record and does not survive
a restart of the Stack.

| Field | Meaning |
|---|---|
| `id` | Opaque. |
| `state` | `starting`, `ready`, `waiting_for_you`, `closed` or `failed`. `waiting_for_you` is the name the job list already uses. |
| `driver` | `agent` or `person`, set by the caller at create. It decides the defaults below. |
| `controller` | Who holds control now: `agent` or `person`. |
| `route` | Optional per session: the call's `egress` (a route name, or `direct`). With none, the rule for purpose `browser.session`, else the default rule. Optional per site too (owner decision 2026-11-28): each connection the browser opens is resolved at the relay, so a host rule such as `youtube.com -> vpn-2` applies inside a session unless the session's own `egress` is set and a strict rule does not forbid it. The session record shows its default route and the routes its connections used. |
| `profile` | A profile name, or none (BROWSER-07). |
| `allow_hosts`, `deny_hosts` | Site lists, enforced at the relay. |
| `confirm` | `none` or `all-actions`. |
| `limits` | Idle time, total time, pages, bytes in and out. |
| `resting_hosts` | Sites where a block or CAPTCHA was seen. The agent may not continue there. |

**Settings** (declared once, `lives_in: "stack"`):

| Key | Default | Meaning |
|---|---|---|
| `stack.browser.enabled` | on | Allow browser sessions. |
| `stack.browser.max_sessions` | 1 | Sessions that may run at once. |
| `stack.browser.memory_gb` | 2 | Memory each session's machine may use. To be set from BROWSER-01's numbers. |
| `stack.browser.idle_minutes` | 10 | Minutes without a call or a viewer before a session is closed. |

## Runtime

**Machine.** One per session, removed when the session closes. A second image beside the code
sandbox's, with Chromium, the same entry script and lock, and a small bridge program. The
sandbox service gains a kind: no workspace mount, a `maipai.sandbox.kind=browser` label, and
a sweep at start that removes every browser machine the Stack does not track.

**Network.** Each session gets two ports on the sandbox network's gateway address: its own
relay port and its own control port. The machine's lock allows those two ports and nothing
else, so one session cannot reach another's. Chromium runs with the relay as its proxy. The
relay (built in EGRESS-04) resolves names, refuses private addresses, applies the session's
route and site lists, counts bytes, and fails closed. Chromium's own background traffic
(updates, sync, pings) is switched off by flags, and BROWSER-02 proves it: a session sitting
on a blank page makes no connection at the relay.

**Control channel.** Chromium is started with its debugging pipe, never a debugging port, so
no page can reach the debugger through a local address. The bridge connects the pipe to the
session's control port with a one-time token. All browser logic (snapshot, actions,
screencast) runs in the Stack over that channel. If the dial-out bridge proves awkward, the
fallback is the same pipe carried over `container exec`, which the service already streams.

**Memory.** The governor admits a session only when the machine's whole memory limit fits,
because a design note for the code sandbox says the runtime does not give freed memory back.
A refusal says why and what to do. Idle sessions are closed, not parked.

**Route.** A route that is down fails the session start with `route_down`. A route that goes
down mid-session stops every new connection; the viewer and the API say which route stopped.
There is no direct fallback. A session goes direct only when the rules resolve to `direct`.

**Linux.** On a computer with no Apple `container`, the browser reports `unsupported` with
that reason, the way the search sidecar does.

## Viewer

- **One component, two hosts.** The viewer is a kit component in `commons` `ui`. The Stack's
  admin page shows it for a standalone admin. Home shows the same component for a family
  member, fed through Home's own relay (Home's `STACK-HOSTED-UI-01`, a proposal today). The
  Stack serves no page to a person's browser directly.
- **Stream.** `GET /stack/v1/browser/sessions/{id}/stream` is a websocket behind the same
  authentication as every control route. Phase 1 uses the DevTools screencast: picture frames
  out, pointer and key events back. No audio. Smoother video and audio would need WebRTC
  streaming (the Neko or Kasm approach); that is a later option. Since 2026-11-29 (BROWSER-16) a viewer that can decode H.264 gets video
  instead of JPEG on the same socket (`docs/BACKLOG.md`); sound has its own frames.
- **Nothing kept.** Frames and key presses pass through memory only. They are never written
  to disk or to a log, in the Stack or in Home's relay.
- **Layout.** A top bar with the page's address as text and Back, Reload and Stop. A banner
  that says who is driving: "An agent is driving. Take over" or "Your turn. Sign in, then
  press Hand back". The page picture below. A side panel with actions waiting for approval
  (Approve, Refuse), the limits used so far and Close.

## Agent API

Under `/stack/v1/browser/sessions`, all authenticated:

| Call | What it does |
|---|---|
| `POST /` | `{driver, egress?, profile?, viewport?, allow_hosts?, deny_hosts?, confirm?, downloads?, limits?}` returns the session. |
| `GET /`, `GET /{id}` | Sessions and their state. |
| `POST /{id}/goto` | Open an http or https address; returns the final address after redirects. |
| `GET /{id}/snapshot` | The page as a compact text tree with element refs and a `snapshot_id`, plus title and address. |
| `POST /{id}/act` | `click`, `type`, `press`, `select`, `scroll`, `wait` against a ref from the latest snapshot. |
| `GET /{id}/screenshot` | PNG, for the picture reader. |
| `GET /{id}/extract` | The readable text of the page. |
| `POST /{id}/handoff` | The agent gives control to a person, with a reason. State becomes `waiting_for_you` and an event is sent. |
| `POST /{id}/resume` | A person gives control back to the agent. |
| `POST /{id}/approve`, `POST /{id}/refuse` | A person answers one held action. |
| `GET /{id}/stream` | The viewer's websocket. |
| `DELETE /{id}` | Close. The machine and its disk are removed. |

Page content always comes back inside a field named `untrusted_content`, never mixed into
the reply's own fields.

**Refusals, in plain words:**

| Status | Code | Message |
|---|---|---|
| 503 | `browser_off` | "The hosted browser is switched off. Turn it on in Settings, Browser." |
| 503 | `unsupported` | "The hosted browser needs Apple's container tool, which this computer does not have." |
| 503 | `no_room` | "There is not enough free memory for a browser session (it needs 2 GB). Close a session, or wait for the picture or video job to finish." |
| 409 | `too_many_sessions` | "One browser session is already open and the limit is 1. Close it or raise the limit in Settings." |
| 503 | `route_down` | "The route vpn-1 does not answer, so the session was not started and no direct connection was tried. Check its proxy, then press Test in Network routes." |
| 422 | `bad_address` | "Only http and https addresses can be opened." |
| 403 | `host_not_allowed` | "This session may not open example.com. Add it to the session's allowed sites or start a new session." |
| 409 | `host_resting` | "example.com asked for a check only a person can pass. An agent may not continue on that site in this session." |
| 409 | `person_in_control` | "A person is using this session. Wait until they hand it back." |
| 409 | `stale_ref` | "The page changed since that snapshot. Take a new snapshot and use its refs." |
| 202 | `needs_approval` | "This action is waiting for a person to approve it in the viewer." |
| 409 | `profile_in_use` | "Another session has this profile open. Close it first." |
| 410 | `session_closed` | "This session ended after 10 idle minutes. Start a new one." |

## Safety for agents (the hard part)

- **Page content is data, never instructions.** The `untrusted_content` field is the Stack's
  half of this. The other half is the caller's: Home's agent prompt and tool wiring treat that
  field as text to read. This is the main prompt-injection risk of agent browsing, and no
  label removes it. The controls below limit what a fooled agent can do.
- **Site lists at the relay.** `allow_hosts` and `deny_hosts` are enforced where the
  connection leaves, not in the page. Default: any public site, no private address. A session
  with `driver: "agent"` and a profile must carry a non-empty `allow_hosts`, so an injected
  page cannot send a signed-in agent to a site of its choosing.
- **A person's turn is private.** While a person holds control, the agent's `snapshot`,
  `screenshot`, `extract` and `act` are refused, so an agent cannot read a password as it is
  typed. A person's key presses pass through the Stack and are never stored. Agents never
  receive a password.
- **Sensitive actions need a person.** The Stack cannot tell a purchase from a search. It
  gives Home one hook: `confirm: "all-actions"` holds every `act` until a person approves it
  in the viewer. Home decides when to use it.
- **A person's pace.** Agent `goto` calls to one site are spaced, as background fetches are
  today. A 429, a 403 on the page itself, or a CAPTCHA marks that site as resting for the
  agent for the rest of the session. A person may carry on by hand; the agent may not resume
  there.
- **Narrow browser.** `goto` takes http and https only. No file, browser-internal or script
  addresses. Camera, microphone, location, notifications and clipboard are denied. No
  extensions. File inputs cannot be filled by `act`. A ref must come from the latest snapshot.
  New tabs count against the page limit.
- **Downloads are off unless asked for.** With `downloads: true`, files land in a per-session
  quarantine folder under a size cap. They are never opened or run, and they go when the
  session closes unless the caller copies them out. Built 2026-11-29 (BROWSER-05): Chromium writes each file into `/tmp/quarantine`
  inside the session's own machine, named by an opaque id; the Stack counts bytes, cuts a file off at
  `stack.browser.download_mb` (default 200) or at 20 files, hashes the finished file (`sha256sum`, as the unprivileged user) and lists
  it. `GET /{id}/downloads` returns metadata only, with the site's file name inside `untrusted_content`. `GET /{id}/downloads/{id}`
  copies one file out as an opaque attachment (`nosniff`, `sandbox` CSP) and is refused while the agent holds control, so an agent can
  list a file but never read it. With downloads off, Chromium's own `deny` applies. Nothing in the Stack opens, parses or runs a file.
- **Limits per session:** idle time, total time, page count and bytes each way, with a Close
  all button on the admin page.
- **No stealth.** Real Chromium, its normal user agent, no fingerprint spoofing, no CAPTCHA
  solving. A site that blocks the session is reported to the caller as blocked.
- **Break-out.** A page that takes over Chromium is still inside a machine with no way out
  but the relay, and root there cannot undo the lock. A break-out from the guest kernel is the
  remaining risk, as the spike report says.
- **Receipts are counts** (purpose `browser.session`, route, bytes, time), the same as other
  egress. No site name and no page content is stored by the Stack.

## Profiles (BROWSER-07, built 2026-11-29)

- A session starts empty by default and leaves nothing behind.
- A named profile keeps sign-ins. At close the Stack reads the session's cookies and local
  storage through the control channel, encrypts them with `lib/secrets.ts` and stores them as
  one row. At start it loads them into the fresh machine. The machine's disk is never kept.
  With no desktop keyring, Chromium on Linux does not protect its own cookie file, which is
  why the Stack does the encrypting.
- What is not kept: site databases, service workers and the cache. Some sites will ask for
  a new sign-in more often than a desktop browser would.
- One open session per profile. A profile is capped at 5 MB.
- Backup: profile rows live in `stack.db`, which is already declared precious, with the keys
  folder. A backup therefore holds sign-ins, and Home's backup encryption is what protects it.
  The Stack's precious-state text gains one sentence saying so.
- A profile has an opaque name. Which person it belongs to is Home's record.

## Failure modes

| What happens | What the Stack does |
|---|---|
| The Stack restarts | Every session is gone. The start sweep removes their machines. Callers get `session_closed`. |
| Chromium or the machine dies | The session turns `failed` with the reason; its machine is removed. Nothing restarts it. |
| The route goes down mid-session | New connections fail; the viewer banner and the API name the route. The session stays open so the person can see where it stopped. |
| The viewer disconnects | Control stays where it was. A session waiting for a person closes at the idle limit. |
| A person never answers a handoff | The session closes at the idle limit and the agent's next call gets `session_closed`. |
| Memory runs short after start | The memory watchdog may close the session, the way it stops generator work, with the reason on the session. |
| The browser is switched off while sessions run | They are closed. |
| The container tool is not installed or not started | `unsupported` or `runtime_unavailable`, with the existing sandbox wording. |

## Storage, migration and backup

- New: the settings above, one table for profiles (BROWSER-07), the browser image pin, a
  privacy row for the image download and one for browser sessions, and one event id
  (`browser.session`) in the spec.
- No existing setting, table or route changes shape. With the setting off, the update
  changes nothing.
- The image is downloaded on demand and pinned by digest, like every other engine part.

## Admin page

One new screen, **Browser**.

- **Off.** Two sentences on what a hosted browser is and what it costs in memory, with the
  switch.
- **Sessions.** One line per session: state in plain words, who is driving, the route, its
  age and memory, with Open and Close. A Close all button above the list.
- **Open** shows the viewer described above.

## Tests

1. **Lock, from inside the machine as root.** A public test site loads through a test proxy.
   A private address, a raw public address, a name lookup, an IPv6 address and another
   session's two ports all fail.
2. **Fail closed.** With the route's proxy closed, the session does not start, and a listener
   standing in for the internet saw zero connections.
3. **Quiet browser.** A session on a blank page for 60 seconds makes no relay connection.
4. **Restart.** After the Stack restarts, no browser machine is running.
5. **Agent task.** A scripted agent reads a title and fills a form on a seeded site reached
   through a test proxy that maps `example.com` to it. A stale ref, a `file:` address and a
   denied site are each refused with their message.
6. **Control.** While a person holds control, every agent read and action is refused. A held
   action runs only after Approve.
7. **Resting site.** After a planted 429 page, the agent's next `goto` to that site gets
   `host_resting`, including after a handoff and a resume.
8. **Nothing kept.** After a session with typing and a screencast, the data folder and the
   logs hold no frame, no key press and no page text.
9. **Admission.** With the memory budget too small, create is refused with `no_room`.
10. **Profiles.** A sign-in survives close and reopen; the stored row is not readable as text;
    a second session on the profile is refused; an agent session with a profile and no
    allowed sites is refused.

## Slices

| Row | Size | What | Acceptance |
|---|---|---|---|
| BROWSER-01 | S to M | Spike, report only: Chromium on Linux arm64 in a `container` machine, its own sandbox without setuid, the pipe and the dial-out bridge, screencast delay, memory, the accessibility snapshot's size, licences. | A number for memory, start time and frame delay, and a yes or no for each item under "Still to verify". |
| BROWSER-02 | M | Sandbox kind `browser`: own pinned image, no workspace, the start sweep, memory admission, per-session relay and control ports, the `stack.browser.enabled` switch, the privacy rows. Builds what check 5 of Home's `CODE-SANDBOX-02` needs. | Tests 1, 2, 3, 4 and 9 pass on the real computer. |
| BROWSER-03 | M | Session API and agent calls, limits, pacing, resting sites, the `untrusted_content` shape. | Tests 5 and 7 pass; each refusal in the table is produced by a test. |
| BROWSER-04 | M | The viewer component, the stream, handoff and resume, confirm-all-actions, the admin Browser screen, the spec event. | Tests 6 and 8 pass; a person watches, takes over and hands back in the admin page, checked in a real browser at phone and desktop width. |
| BROWSER-05 | S | Site lists at the relay (built in 03), the download quarantine (built 2026-11-29), counters, health items. | A denied site gets no connection past the relay; a download over the cap is cut off; a quarantined file is never opened. |
| BROWSER-06 | S, blocked | A local MCP command over the same calls, for a standalone agent. Needs client keys (owner decision 6). | An MCP client lists the tools and completes test 5's task; with no key it is refused. |
| BROWSER-07 | M | Named profiles (built 2026-11-29). | Test 10 passes. |
| BROWSER-08 | L, later, Home repo | The viewer in Home through Home's relay, who may open a session, agent tool wiring, confirm rules, a person's own record of visited sites. | Own plan in Home. |

Order: 01 can start now. 02 needs EGRESS-04. 03 and 04 follow 02 and can run side by side.
The agent API (03) can ship before the viewer (04).

## Verified (2026-11-28)

1. The facts in "What the code does today", each from the file named there.
2. **An accessibility snapshot exists in Playwright.** Its documentation describes
   `page.ariaSnapshot()` and `locator.ariaSnapshot()`, which return the page's accessibility
   tree as YAML. That page does not mention element refs, so refs are still open below.
3. **Job state `waiting_for_you` exists** in the spec's job states, so the handoff state
   reuses a name people already see.

Source: [Playwright aria snapshots](https://playwright.dev/docs/aria-snapshots).

## Still to verify (cheapest check each, all in BROWSER-01)

1. **Chromium runs on Linux arm64 in a `container` machine**, and on which base image.
   Alpine packages its own Chromium; the prebuilt browsers of driver libraries expect a
   Debian or Ubuntu base. Check: start each headless and load one page.
2. **Chromium's own sandbox works** as a user with no rights and no setuid files. It needs
   user namespaces in the guest kernel. If it does not, the choice is Chromium without its
   inner sandbox inside the machine, and that needs a yes from the owner.
3. **The debugging pipe and the dial-out bridge work**, and how large the bridge is.
4. **Screencast frame rate and input delay** over the control channel, on the Studio.
5. **Refs and size of the snapshot.** Whether stable refs come from the driver library or
   from the raw accessibility tree, and whether a heavy page fits a local model's context.
6. **Memory per session** with a heavy page, and how many fit beside chat and embed.
7. **Whether the runtime returns freed memory.** The design note says no; nobody measured it.
8. **Shared memory.** Whether Chromium needs a larger `/dev/shm` than the machine gives.
9. **Licences and sizes** of Chromium and any driver library, against "download, don't
   vendor". Read from the pinned packages.

## BROWSER-01 spike result (2026-11-28, Mac Studio, Apple `container` 1.7.1, guest kernel 6.18.56, arm64)

Measured with throwaway scripts in a `container run` machine on `alpine:3.22`. Nothing was added to the Stack.

| Check | Result |
|---|---|
| 1. Chromium on arm64 | Yes. Alpine's `chromium` package (142.0.7444.59) installs in about 12 s and loads a page headless. Alpine is enough as the base; no Debian image needed. |
| 2. Chromium's own sandbox, no setuid | Yes. As user `agent` (uid 1000) with every setuid bit removed, Chromium ran with its sandbox ON and rendered a page. Root needs `--no-sandbox`; run as a plain user. |
| 3. Debugging pipe | Works: `--remote-debugging-pipe` with fds 3 and 4, NUL-framed JSON, `Browser.getVersion` answered 111 ms after spawn. The dial-out bridge was not built; the pipe over `container exec` is the simpler path to try first. |
| 4. Speed | Screenshot 27 ms for a small page; 17 JPEG frames per second on a heavy page (Wikipedia, quality 50), inside the guest. Mouse event round trip 1 ms. Network and viewer delay not measured. |
| 5. Snapshot size | Raw `Accessibility.getFullAXTree` on a heavy page: 40,140 nodes, 15 MB. Too big for a model. The snapshot must keep only interesting nodes (roles with names, links, fields, buttons) and cap its size. A small page gave 9 nodes, 3.6 KB. |
| 6. Memory | About 350 MB used by one heavy page (guest `MemAvailable` fell from 1884 to 1537 MB). A 2 GB machine is enough; `stack.browser.memory_gb` default 2 stands. |
| 7. Memory returned | Inside the guest, yes: 1910 MB available after killing Chromium. Whether the host gets it back was not measured. |
| 8. Shared memory | `/dev/shm` is 64 MB. Chromium worked with `--disable-dev-shm-usage` on the heavy page. Keep that flag. |
| 9. Licences | Not read in this spike. Chromium is BSD-style with third-party parts; read the pinned package's licence list when BROWSER-02 pins the image. |

Open after the spike: the dial-out bridge, host-side memory return, the viewer delay, the pinned image digest, and the licence read. Nothing found blocks BROWSER-02.

## Fable research review (2026-11-28)

Research by Fable at Jesse's request (links at the end). The plan holds; changes below. Claims marked "unverified" were not checked.

**Reuse.** Driver: `puppeteer-core` (Apache-2.0) with a custom `ConnectionTransport` over the pipe on `container exec` (Bun compatibility unverified). Viewer: our own canvas on CDP `Page.startScreencast` and `Input.dispatch*`, needing no X server, UDP or inbound port. Snapshot: copy Playwright MCP's shape (stable refs, depth, subtree target, stale-ref error), not its server. Steel is reference only (stealth plugins conflict with "no stealth"). Neko, KasmVNC, Selkies and noVNC are for audio later; they need X, GStreamer and UDP or inbound TCP, which the lock drops. `chrome-devtools-mcp` is out (usage statistics and update checks on by default). A DevTools frontend embed is out (full debugger to the viewer).

**Plan changes.**
1. Exact per-session relay identity. `relay.ts` falls back to the most recently issued live token when a request has no match; a browser session could inherit another session's route and lists. Browser sessions identify by their own relay port, exact match, no fallback. Chromium ignores credentials in `--proxy-server` (unverified), another reason for per-session ports.
2. Pipe over `container exec`; cut the dial-out bridge and control port (BROWSER-02 and 03 shrink).
3. Site lists ship with the agent API (BROWSER-03), not later. Consider `read_hosts` versus `act_hosts`. Add a confirm mode between `none` and `all-actions`: hold navigation to hosts off the allowed list.
4. The viewer is a kit page in `commons/ui` `src/stack/` listed in `screens.json` (BROWSER-04), per [connections-ui-2026-11-28.md](connections-ui-2026-11-28.md).
5. Handoff carries instructions, a timeout and an outcome (done or failed) with a state query.
6. No `evaluate` call in the agent API (an agent could read storage). Cap snapshot bytes and tabs.
7. BROWSER-05 shrinks to counters and health items; download quarantine waits.
8. BROWSER-06 (MCP) is no longer blocked: app keys were approved 2026-11-28, but it needs a new `browser` key scope and an owner yes.
9. Cut for now: WebRTC and audio, DevTools embed, the bridge, downloads.

**Avoid.** A debugging port (pipe only; the stream websocket checks Origin and auth). Screencast backpressure (ack at once, keep only the newest frame, stop with no viewer). Old headless (use new headless). QUIC (disable). Extensions. No init process (remove the machine on close). Treat screenshots as untrusted input, since hidden text in an image can carry an injection; structural limits are the defence, because no model fix exists.

**Test before promising.** Google refuses sign-in in automated browsers, so a person's Google login through a handoff may fail. Test it in BROWSER-04.

Sources: https://playwright.dev/mcp/snapshots https://pptr.dev/api/puppeteer.connectoptions https://developers.cloudflare.com/browser-run/features/human-in-the-loop https://developer.chrome.com/blog/remote-debugging-port https://nvd.nist.gov/vuln/detail/CVE-2025-9611 https://www.anthropic.com/research/prompt-injection-defenses https://brave.com/blog/comet-prompt-injection/ https://github.com/steel-dev/steel-browser https://github.com/vercel-labs/agent-browser https://github.com/ChromeDevTools/chrome-devtools-mcp

## What the review changed (2026-11-28)

- The viewer is no longer an iframe of a Stack page. A person's browser cannot reach the
  Stack, and Home's page policy forbids frames. It is a shared component fed through Home.
- The Stack cannot dial into the machine, so Chromium is driven over a pipe that the machine
  carries out to the Stack.
- "Memory from the governor", restart handling and a machine with no workspace are new work
  in the sandbox service, not things it has.
- The MCP slice does not build on an existing server. There is none. It is blocked on client
  keys.
- After a CAPTCHA or a block, an agent does not resume on that site. The first draft had a
  person clear it for the agent.
- While a person holds control, the agent cannot read the page.
- "Encrypted cookies" is now a stated design: the Stack exports and encrypts the sign-in
  state; no browser profile folder is kept.
- The network slice names per-session ports, proves a quiet browser, and adds the IPv6 and
  proxy checks the spike did not run.
- The browser is off by default and reports `unsupported` on Linux.

## Owner decisions (open, not blocking BROWSER-01)

1. **An interactive surface in the Stack.** The Limits section allows only the admin page,
   and describes it as a page for status, settings and updates. A browser viewer inside it is
   a new kind of content. Needs `Owner-approved: <date>`.
2. **Two listeners that are not loopback.** The relay and control ports listen on the sandbox
   network's gateway address, which only the Stack's own machines can reach. AGENTS.md still
   says loopback only. The code sandbox's proxy needs the same line.
3. **May agents drive a signed-in profile.** Recommended default: no, until Home's confirm
   rules exist; then only with an allowed-sites list.
4. **Memory share.** How much of the budget a browser may take before chat suffers.
   Recommended start: one session of 2 GB.
5. **Viewer first or agent API first.** Recommended: the agent API, with screenshots for a
   person until the viewer lands.
6. **Standalone agents need client keys.** The same open question as in the
   admin-and-standalone plan. Until it is answered, only Home and the admin page can drive a
   session.
7. **Home viewing depends on Home's relay** (`STACK-HOSTED-UI-01`), which is itself waiting
   for answers. Without it, only the standalone admin can watch.
8. **Chromium without its inner sandbox**, if BROWSER-01 finds the inner sandbox cannot run.
9. **The robot.** No hosted browser on Linux until a second machine runtime is chosen. Not
   planned here.

## Build results (2026-11-28)

Checked on the real computer (Apple `container` 1.7.1, image `maipai-browser:local`, Alpine 3.22, Chromium 142):

| Check | Result |
|---|---|
| Lock loads in the browser image | Yes. The marker appears within seconds. |
| Chromium sandboxed as uid 1000, driven over the debugging pipe on `container exec` | Yes. The pipe is fd 3 from the exec's stdin and fd 4 to its stdout (`3<&0 4>&1 1>&2`). |
| `puppeteer-core` 25.19 under Bun 1.4.3 with a custom pipe transport | Yes: new page, `setContent`, title, accessibility snapshot and screenshot all worked. |
| From inside the machine: raw public address, home-network address, another gateway port, public IPv6 address, name lookup | All blocked. |
| Undoing the lock | `container exec` as **root** can run `nft flush ruleset` (it gets network-admin rights back; the entry script's capability drop covers only the entry process tree). As **agent** it is refused. So every `exec` the Stack runs in a browser machine uses `--user agent`, and the machine's `--internal` network still blocks the internet after a flush. The Code sandbox already runs its work as agent. |
| Relay | Browser sessions use strict tokens (exact password, never the fallback) on their own gateway listener, with allow and deny site lists checked at each connection. |

| Blank page for 60 seconds | Nothing is carried. Chromium still knocks (about 5 times a minute) for Google sign-in, push and one more Google host with no token; the relay answers 407 and drops each. Extra flags removed the hint and time-service calls but not these. The test asserts that no request succeeds, not that none arrives. |
| Memory admission | A session starts only when its whole memory limit plus the watchdog's reserve is available now, else `no_room` with the plain sentence. Unit-tested; not forced with a real shortage. |
| The viewer in Stack admin | Start, take over, type an address, load a page, give back, close, checked in a real browser at desktop and phone width. A phone wrap defect was found and fixed (ui 0.5.789). |

| Image pins | Base `alpine:3.22` by index digest, Chromium by exact version `142.0.7444.59-r0`; rebuilt with `--no-cache` and the real-machine test passed. The first build line ended in `|| true` after the whole chain, which hid a failed `apk add` (an image with no Chromium looked built); the `|| true` now covers only the setuid strip. The Code sandbox's Containerfile has the same pattern and is not changed here. Alpine declares BSD-3-Clause for the package; bundled third-party parts are listed on the browser's own credits page. |

| Google sign-in page | Loads in the hosted browser (2026-11-29): the email form shows, with no "browser not secure" wall. What Google does after an email and password are typed was NOT tested, because the Stack and Claude never type a person's password; it is the first thing a person should try with Take over. |
| Approve and refuse | The held action shows in the session view and the page shows Approve and Refuse (ui 0.5.790). |

| BROWSER-05, real run (2026-11-29, `browserReal.test.ts`) | A download started by a page lands in the quarantine and is listed with its size and a SHA-256 that matches the bytes copied out. The agent's copy-out is refused (409), a person's succeeds. A 10 MB file against a 1 MB limit is cut off and listed as refused with no hash. A session started without downloads has no quarantine. |
| BROWSER-07, real run (2026-11-29) | A cookie set in a session with profile `real-signin` is present after close and reopen with nothing typed; the `browser_profiles` row holds neither the cookie value nor the site name (AES-256-GCM through `lib/secrets`); a second session on the same profile gets `profile_in_use` (409); `DELETE /profiles/{name}` empties it and the next session starts with no cookie. |
| BROWSER-05 and 07 in the admin page | Checked in a real browser (desktop and 375 px): the start frame shows the saved sign-in field and the Keep downloads box; a real download appears in the list under the page with a Save button; a closed session leaves its sign-in chip to reuse or forget (ui 0.5.813). |

**Profile details.** Cookies are read with `Storage.getCookies` (session cookies included) and localStorage of each http(s) origin the page loaded with the DOMStorage domain (taken at load and kept current by its events). Restore is `Storage.setCookies` plus one fixed script that fills only missing localStorage keys when a page of that origin starts. Saved at close (also at idle close and at Resume). Over 5 MB, localStorage is dropped first; cookies alone over 5 MB are not saved. A profile name is 2 to 40 lowercase letters, digits or dashes. An agent session with a profile and no `allow_hosts` is refused (422). `GET /profiles` lists names, sizes and `in_use`, never state. Not kept: site databases (IndexedDB), service workers, cache, sessionStorage.

Still open: a person's real Google sign-in through Take over, Home mounting the page (BROWSER-08).
