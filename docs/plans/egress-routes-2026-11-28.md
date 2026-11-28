# Egress routes: sending the Stack's web traffic through a VPN (plan, 2026-11-28)

Status: plan only, nothing built. Asked by Jesse 2026-11-28. Reviewed against the code the same
day; the review's corrections are listed under "What the review changed". Not yet
owner-approved: the items under "Owner decisions" are open, and no rule file (`AGENTS.md`,
`RULES.md`, the org docs) is changed by this plan.

## Bottom line

1. **The Stack owns routes, rules and the work.** A person who runs the Stack with no Home
   can say "all podcasts through vpn-4", "all web searches through vpn-3" and "this one
   video through vpn-2", by admin page or by API. Home is a screen over the same API. Home
   keeps no route record, no login and no household-wide rule. A choice that belongs to one
   person or one feed ("this feed uses vpn-2") is a route name kept with that person's or
   feed's own settings in Home and sent as `egress` on the call.
2. **A route is an address, not a VPN client.** The Stack stores a named HTTP proxy that
   someone else runs (gluetun is the recommended one, one container per exit). The Stack
   never starts, stops or configures the tunnel (AGENTS.md: no control of other tools).
3. **One door, two shapes.** Code inside the Stack calls `egressFetch(purpose, url, options)`.
   Programs the Stack starts (yt-dlp, the search sidecar, uv, a sandbox machine) reach the
   web only through the egress relay, a small proxy inside the Stack that applies the same
   rules. A test fails on any outbound call that uses neither.
4. **Fail closed.** A route that is down, paused or unknown fails the request with a fix. It
   never falls back to a direct connection.
5. **Default is direct.** Nothing changes for anyone who adds no route.

## What it is for

Asked by Jesse:

| Use | How | Notes |
|---|---|---|
| All podcast downloads through one route | A rule on purpose `podcast.episode` | The segments service fetches the audio itself (`segments/service/service.ts`). |
| One specific video through another route | `egress` on one `media.fetch` job | The job exists today (yt-dlp 2026.8.19). It needs the relay (EGRESS-04). |
| All web searches through one route | A rule on purpose `search` | Runs in the ddgs sidecar, a separate process (EGRESS-04). Blocked on owner decision 6. |

Not asked, worth designing for, ordered by value:

| Use | How it fits |
|---|---|
| **Arbitrary file download** | Job kind `file.download`: one http or https file URL, with progress, cancel and a result file. One implementation for Home, the admin page and a standalone caller. It never installs anything: a model, engine or LoRA still arrives only through its own pinned and checksummed path (AGENTS.md goal 4). Video pages stay with `media.fetch`. |
| **Host rules** | "Anything going to example.com uses vpn-2", for sites that block one exit or need a country. Applies wherever the Stack knows the destination before it connects: in-process fetches, `file.download`, `media.fetch` and `media.segments`. |
| **Page reads for chat and agents** | The Stack reads no pages today; Home's retrieval does. Purpose `page.fetch` is declared now so a rule can exist, and is served when Home moves its page reads to the door (EGRESS-08). |
| **Privacy lane for sensitive lookups** | A purpose Home marks sensitive always uses a route, so the home address stays out of the destination's logs. A `strict` rule stops a caller from overriding it. |
| **Geography** | Routes carry an `exit_hint` (a country label, typed by the admin). The Stack cannot prove where a proxy exits, so the label is the admin's claim. |
| **Updates and installs** | `model.download`, `engine.download`, `engine.environment`, `update.check`, `lora.install`, `lora.browse`: hide the home address from Hugging Face, GitHub, PyPI and Civitai. Default direct, because large downloads pay the VPN's speed cost. |
| **Per-person rules** | The Stack is anonymous, so it cannot do this. Home passes `egress` per call for a person whose settings name a route (a child profile's searches through a filtering route, say). |
| **The robot** | The door, the relay, routes and rules are plain Bun code and work on Linux. Two parts do not exist there yet: the ddgs sidecar has only a `darwin-arm64` requirements file, and yt-dlp has `darwin-arm64` and `linux-x64` only. Search and video routing on the robot wait for those pins. |
| **Hosted browsing** | Its own plan: [hosted-browser-2026-11-28.md](hosted-browser-2026-11-28.md). It uses the relay built here. |

Considered and left out:

- **The Stack as a proxy for other apps and devices.** That is "control of other tools" and
  "people" from the Limits section, and it needs client keys. The relay in this plan is not
  that: it listens on loopback, accepts only a one-time token the Stack gave a program it
  started, and is not a product surface. A person who wants their own browser on a route
  pastes the route's address into that browser; that costs one docs page.
- **Torrents and peer-to-peer.** Port forwarding, long-lived inbound connections and the
  legal exposure are all out of scope.
- **Rotating exits, and failover groups.** The org third-party rules say the Stack behaves as
  the user would and never retries through a block. A site's quiet mode (`media/hosts.ts`)
  is kept per destination host across every route, so changing the route never clears it,
  and a request a site refused is never tried again through another route. Groups of routes
  with failover are not in this plan.
- **Routing local traffic.** Calls to an engine on loopback, to a server bound by a
  `host_url` setting, to the gluetun control address and to a private address a caller
  explicitly allowed never reach a proxy.
- **SOCKS5 in the first release.** Bun's `fetch` refuses it (see "Verified"). gluetun offers
  an HTTP proxy, so nobody is blocked. SOCKS5 can come later through the relay.

## What the code does today (verified 2026-11-28)

| Fact | Evidence |
|---|---|
| The Stack does not use the shared SSRF guard. | `backend/package.json` pins `@maipai/core` at `core-v0.1.0`. That tag's `ssrfGuard.ts` (92 lines) only has `assertNotPrivateHost`, and nothing in `backend/src` imports it. The pinned `guardedFetch` arrives in `core-v0.1.5`; the newest tag is `core-v0.1.7`. |
| The name `guardedFetch` is taken in the Stack. | `lib/requestGuard.ts` exports an unrelated wrapper for incoming requests. |
| The segments fetch has its own guard. | `segments/service/service.ts` keeps a private-address list, resolves with `resolve4` and `resolve6`, pins the connection through `node:http`, allows ports 80 and 443 only, caps the file at 250 MB and takes `allowPrivate`. It is a second copy of the guard's idea, with a shorter IPv6 list. |
| Model and engine downloads use a bare `fetch`. | `lib/download.ts`: no guard, redirects followed by the runtime unless a token is in play, and the full URL in its error text. |
| Outbound calls are spread out. | Nine files call `fetch` directly and eight more take an injected `fetch` that defaults to the global one (catalog check, Hugging Face lookups, LoRA browse and install). Three programs fetch outside the process: yt-dlp, the ddgs sidecar and uv. |
| A proxy variable in the service's environment would already reroute everything. | Bun 1.4.3 honours `HTTP_PROXY` and `HTTPS_PROXY`, including for loopback targets, and `managedEnv` hands the same variables to every child. Measured with a loopback listener for `HTTP_PROXY`; the installed Bun types name both. |
| Settings cannot hold the rules. | A `StackSetting` key must match `^stack(\.[a-z][a-z0-9_]*)+$` and a value is a number, a boolean or text. A host pattern is not a legal key and a list is not a legal value. |
| No named secret store exists. | `lib/connections.ts` says storing a token is a later phase. Today's secrets are ciphertext from `lib/secrets.ts`: secret settings (the Hugging Face token) and the LoRA site keys. |
| The privacy rows are fixed text. | `lib/privacy.ts` says "straight from this computer" in most rows, and `tests/privacyRows.test.ts` expects the route to return exactly those rows. |
| Reply headers are named `x-maipai-*`. | `@maipai/spec` `role-reply-headers.ts`: `x-maipai-engine`, `x-maipai-model`, `x-maipai-revision`. |

## Model

Record shapes are declared in `@maipai/spec` first, then the Stack, then Home. Each record
carries `id`, `provenance` and `hlc` from its first write.

**`egress-route`**

| Field | Meaning |
|---|---|
| `id` | `route_` plus six or more lowercase letters and digits. Rules point at the id, so a rename breaks nothing. |
| `name` | What the person types: `vpn-1`. Lowercase letters, digits and dashes, 1 to 31 characters, unique. `direct` is reserved. |
| `kind` | `http` in the first release (the proxy address may be `http://` or `https://`). |
| `url` | The proxy address with no login in it, for example `http://192.0.2.10:8888`. |
| `has_login` | True when a user name and password are stored. The login is ciphertext from `lib/secrets.ts` beside the record, the way the LoRA site keys are kept. It is never returned. |
| `exit_hint` | A label the admin types ("US", "UK"). Not checked. |
| `status_url`, `has_status_key` | Optional. A gluetun control address and its API key. The Stack sends it one request only, `GET /v1/publicip/ip`, straight from this computer, and shows the address it reports. |
| `paused` | A paused route refuses every request. |
| `state` | Read-only, see "Honest state". |

**`egress-rule`**

| Field | Meaning |
|---|---|
| `match` | `{ kind: "default" }`, `{ kind: "purpose", purpose }` or `{ kind: "host", pattern }`. One rule per match. The default rule exists from first boot, points at `direct` and cannot be deleted. |
| `route` | A route id, or `direct`. |
| `strict` | When true, a call's own `egress` is refused unless it names the same route. Off by default. |

A host pattern is an exact host or `*.suffix`. Hosts are compared in lowercase ASCII (the
punycode form) with a trailing dot removed. The exact host wins over a suffix, and the longest
suffix wins among suffixes.

**Purpose registry.** Declared in `@maipai/spec` with a plain label and `routable`. A fetch
names one purpose, and a job kind has a default one. First set: `search`, `page.fetch`,
`media.segments`, `podcast.episode`, `media.fetch`, `file.download`, `model.download` (model
files, voice files and the lookups before them), `engine.download`, `engine.environment`,
`update.check`, `lora.install`, `lora.browse`, `route.test`, `browser.session`. A `media.segments`
job defaults to purpose `media.segments`; a caller that knows the file is a podcast episode sends
`purpose: "podcast.episode"`. Home adds its own purposes (`news.page`, `places`, `lyrics`) to the
same registry when it moves to the door, so a rule can exist before the app that uses it. Each
privacy row gains the purpose it belongs to.

**Resolution order**, the same for every caller:

1. The call's own `egress` (a route name, a route id, or `direct`), unless a strict rule
   forbids it.
2. The host rule for the destination, where the destination is known (not for `search`, not
   inside a browser session).
3. The rule for the purpose. If there is none, the rule for the job kind's default purpose.
4. The default rule.

A job resolves its route when it starts and keeps it until it ends, including across a resume
after a restart. A redirect to another host is resolved again, so a host rule also holds for a
site reached by redirect; a call's own `egress` covers every hop.

**Settings** (declared once, `lives_in: "stack"`, all optional):

| Key | Default | Meaning |
|---|---|---|
| `stack.egress.receipt_days` | 7 | Days the per-route counters are kept. 0 keeps none. |
| `stack.egress.receipt_hosts` | off | Also keep the destination site name with each counter line. |
| `stack.egress.download_max_gb` | 20 | Largest file a `file.download` job may fetch. |

## The door and the relay

**`egressFetch(purpose, url, { egress?, allowPrivate?, ...request })`** is the only way code
inside the Stack reaches a public address.

- Direct: it uses the shared guard's pinned fetch (resolve once, refuse a private address,
  connect to that exact address, check every redirect).
- Through a route: it uses Bun's `fetch` with the `proxy` option and `redirect: "manual"`.
  The Stack does not look the name up itself, because that lookup would go to the home's own
  resolver and tell it the destination. The proxy resolves the name.
- Loopback and bound-server calls use a second function, `localFetch`, which refuses any
  target that is not loopback or a configured `host_url` and never uses a proxy. A model
  mirror on the home network (`stack.updates.model_host`) counts as a bound server, so the
  guard does not refuse a mirror the person runs.
- At start the Stack removes `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and
  `DDGS_PROXY` (both letter cases) from its own environment and from `managedEnv`, and raises
  a warning health item naming the variable it ignored. A route is set in Network routes,
  never by environment.

**The egress relay** is a forward proxy inside the Stack for the programs it starts.

- It listens on loopback. A sandbox machine reaches its own relay port on the sandbox
  network's gateway address (see the hosted browser plan and Home's `CODE-SANDBOX-02`).
- Each program gets `http://<route>:<token>@127.0.0.1:<port>` in its environment or its
  proxy argument. The token is random, made for that one process and dead when it exits. The
  user name carries the route the call asked for (empty means "use the rules"), so one
  long-lived program such as the search sidecar can ask for a route per connection without a
  restart.
- The relay resolves the route, refuses private and loopback destinations, fails closed,
  counts the bytes, and connects onward: straight out for `direct`, or through the route's
  proxy with the route's login. The real login never leaves the Stack's own process, so it
  cannot appear in a child's arguments, environment or error output.
- yt-dlp always gets `--proxy`, including for `direct`, so its own reading of the environment
  never decides the path.

**What each call site becomes:**

| Today | After |
|---|---|
| `lib/download.ts` and its callers (model files, voice files, engine builds) | `egressFetch` with `model.download` or `engine.download`. Errors name the host, never the full URL. |
| `updates/catalog.ts`, the engine release check | `egressFetch` with `update.check`. |
| `lib/hf.ts`, `lib/mlxMemory.ts` | The hub library takes a `fetch`; it gets the door bound to `model.download`. |
| LoRA browse and install (`lib/media/lora*.ts`) | `egressFetch` with `lora.browse` and `lora.install`. Their existing rule (the site key goes to the site only, never to a redirect's host) moves into the door. |
| The segments fetch | `egressFetch` with `media.segments` or `podcast.episode`. Its own guard copy is deleted; its port rule, size cap and content-type list stay as options of the call. The reference file uses the job's route. |
| yt-dlp (`media.fetch`) | The relay. |
| The ddgs sidecar | The relay. The sidecar keeps one client per route name, so each route has one fixed browser identity. An unknown route name is refused, never sent direct. |
| uv environment builds | The relay, purpose `engine.environment`. |
| Engine health and role calls on loopback, `host_url` servers | `localFetch`. |

## API

All under the existing authenticated control surface. A request that passes no `egress`
behaves as today.

- `GET|POST /stack/v1/egress/routes`, `GET|PATCH|DELETE /stack/v1/egress/routes/{id}`: the
  route records. A login is write-only.
- `POST /stack/v1/egress/routes/{id}/test`: see "The route test".
- `GET|PUT|DELETE /stack/v1/egress/rules`, by match.
- `GET /stack/v1/egress/purposes`: the registry with labels, for a rule picker.
- `GET /stack/v1/egress/resolve?purpose=&egress=&host=`: a dry run. It returns the route name
  that would be used, the rule that chose it and the route's state. It returns no address and
  no login.
- Every job that fetches (`media.segments`, `media.fetch`, `file.download`) accepts optional
  `egress` and `purpose` in its input, through the existing `POST /stack/v1/jobs`.
- Job records carry a `route` field, and a reply that came from one fetch carries the header
  `x-maipai-egress: <route name or direct>`, the same pattern as `x-maipai-engine`.
- The search sidecar's `/search` takes `egress=<route name>`. Home calls the sidecar itself
  today, so this is where a per-call route for search goes.

**`file.download` input:** `{ url, purpose?, egress?, filename?, expected_sha256?, max_bytes?, output_dir? }`.
The result is `{ path, bytes, sha256, content_type, tls, route }`. The file lands in a folder
the job owns, or in `output_dir` inside a declared write folder, exactly as `media.fetch` does
today. No second downloads folder and no second quota.

**How Home's own fetches use a route (EGRESS-08).** Home asks `resolve`. When the answer is
`direct`, Home fetches with its own guard as today. When the answer is a route, Home sends the
request to `POST /stack/v1/egress/fetch` and the Stack performs it. Home cannot be handed the
proxy address instead: Home may run on another computer that cannot reach the proxy, the login
would leave the Stack, and the fail-closed rule would then depend on Home. Home remembers the
last answer per purpose and fails closed when the Stack is unreachable and the last answer was
a route.

**Refusals, in plain words:**

| Status | Code | Message |
|---|---|---|
| 422 | `unknown_route` | "No route is named vpn-9, so nothing was sent. Pick a route from Network routes, or send `direct`." |
| 409 | `route_paused` | "The route vpn-1 is paused, so nothing was sent. Resume it in Network routes or pick another route." |
| 503 | `route_down` | "The route vpn-1 does not answer, so nothing was sent and no direct connection was tried. Check that its proxy is running, then press Test." |
| 503 | `route_login_refused` | "The proxy for vpn-1 refused the login. Enter its user name and password again in Network routes." |
| 409 | `route_in_use` | "vpn-1 is used by 3 rules. Move those rules to another route or to direct, then delete it." |
| 422 | `egress_locked` | "Searches must use vpn-3 because that rule is strict. Send no route, or change the rule." |
| 422 | `private_target` | "That address is inside the home network. The Stack does not send home-network addresses through a route." |
| 422 | `unsupported_proxy` | "Only HTTP proxies work today. Use the proxy's HTTP port (8888 on gluetun)." |
| 422 | `unknown_purpose` | "No purpose is named x. Read the list at `/stack/v1/egress/purposes`." |
| 502 | `redirect_refused` | "The site redirected to an address the Stack does not fetch. Nothing more was sent." |
| 507 | `download_too_large` | "The file is larger than the 20 GB limit. Raise the limit in Settings or send `max_bytes`." |
| 507 | `no_space` | "This computer has too little free space for the file. Free some space and try again." |

## Security and privacy

- **The guard keeps running, in two modes.** Direct mode is the shared guard's pinned fetch.
  Route mode cannot pin, because the proxy resolves the name. It refuses, before anything is
  sent: a scheme other than http or https; a URL with a user name in it; an address literal
  in a private, loopback, link-local or reserved range (the URL parser has already normalised
  decimal, octal and hexadecimal spellings); `localhost`; names ending in `.localhost`,
  `.local`, `.internal`, `.lan` or `.home.arpa`; and a name with no dot. It follows redirects
  by hand, at most five, and checks each hop the same way. What route mode cannot stop is a
  public name that points at a home address. Only the proxy can stop that, so the proxy must
  not be able to reach the home network. For gluetun that means no `FIREWALL_OUTBOUND_SUBNETS`
  entry that covers the home network. The docs page says so and the route test looks for it.
- **The guard work lands in commons first.** Route mode is added to `core/src/ssrfGuard.ts`,
  tagged, and the Stack moves its pin from `core-v0.1.0` to that tag. The Stack never grows a
  third copy.
- **Credentials.** A route login and a status key are ciphertext at rest, write-only in the
  API, absent from every log line, and deleted with the route. A login is refused in `url`.
  The door drops `Authorization` and `Cookie` when a redirect changes host, and refuses to
  send either over plain http through a route.
- **The hop to the proxy.** With an `http://` proxy on another computer, the proxy login and
  every site name cross the home network unencrypted. The admin page warns when a route's
  address is not loopback and not `https://`, and the docs recommend running the proxy on the
  same computer, published to `127.0.0.1` only.
- **A proxy on the home network is reachable by others.** The docs recommend a login on the
  proxy, and the route test warns when the proxy answers with no login.
- **A new party on the path.** A VPN provider sees every destination and the timing, and can
  read or change plain http. TLS and the pinned checksums still cover model and engine files.
  The door never turns certificate checks off. A `file.download` result says `tls: false`
  when the file came over plain http.
- **Honest privacy page.** `GET /stack/v1/privacy` gains `routes`: each route's name, exit
  hint and the purposes and host rules that use it. A row whose purpose resolves to a route
  no longer says "straight from this computer". The route test is a new row. The route, the
  table in `docs/integrations.md` and `tests/privacyRows.test.ts` change in the same commit
  as the first slice that connects to a proxy (EGRESS-01). The product's promise text is not
  reworded.
- **`file.download` limits.** http and https only; the size cap above, enforced while
  reading, not only from the `Content-Length` header; the free-space check before the first
  byte; the per-host pace and quiet mode from `media/hosts.ts`; a file name from the caller
  or from the last path segment of the URL, sanitised, never from a response header; the
  content type recorded but not trusted; nothing fetched is opened, unpacked or run.
- **Receipts are counts.** Per day, route and purpose: requests, bytes each way, failures,
  last used. No path, query, body or person, and no site name unless the admin turns
  `stack.egress.receipt_hosts` on. Browser sessions and searches never record a site name.
  This keeps to the spirit of Home rule 6a (admins troubleshoot from counts, not from what a
  person did).
- **Limit for programs the Stack starts.** On the host, nothing forces yt-dlp, ffmpeg or uv
  to use the proxy they were given. Fail closed there rests on each tool honouring its proxy
  setting, and a test per tool proves it. A sandbox machine has no such limit: its network
  lock leaves the relay as the only way out.

## The route test

`POST /stack/v1/egress/routes/{id}/test` runs four checks and reports each one:

1. **The proxy answers.** A connection to the proxy address within 5 seconds.
2. **A site loads through it.** One `HEAD` of a test address through the route. The default is
   `https://github.com/`, already a declared host; the admin may name another.
3. **The login is needed.** The same request with no login. A success is a warning: "Anyone on
   your home network can use this proxy. Set a user name and password on it."
4. **The proxy cannot see the home network.** Through the route, a connection attempt to the
   route's own address when that is a home-network address, and to this computer's default
   gateway on ports 80 and 443. Any success is a warning: "This proxy can reach your home
   network. On gluetun, remove the home network from `FIREWALL_OUTBOUND_SUBNETS`." No success
   is reported as "no home address answered", not as proof.

When `status_url` is set, the reply also carries the public address gluetun reports.

## Honest state

| State | Meaning |
|---|---|
| `ready` | A request through the route succeeded in the last 10 minutes. |
| `unknown` | No recent traffic and no test. Requests are tried. |
| `down` | Three failures in a row to reach the proxy itself. Requests fail at once with `route_down` while a probe retries after 30 seconds, doubling to 10 minutes. |
| `needs_login` | The proxy answered 407. Requests fail with `route_login_refused`. |
| `paused` | The admin paused it. |

- Only a failure of the proxy counts: a refused or timed-out connection to the proxy, or a 407.
  A destination's own 4xx, 5xx or timeout never marks a route down.
- A health item is raised when a route turns `down` or `needs_login`, and closed after two
  successes in a row, so a flapping route does not flood the list. The item names the route
  and one fix. A fix button needs a new action, `test_route`, in the spec's closed
  `HealthFixAction` list; until it lands the item carries the fix as text.
- A rule that points at a missing route (a broken restore) is a health item and its requests
  fail closed.
- The Stack cannot prove a proxy is a VPN. When the tunnel drops, gluetun's own firewall stops
  the traffic and the route turns `down`. A proxy with no tunnel behind it exits from the home
  address, and only `status_url` would show that.

## Failure modes

| What happens | What the Stack does |
|---|---|
| A route goes down mid-download | The job fails with `route_down`. Its partial file stays for a resume through the same route. |
| A route is deleted while a rule names it | Refused with `route_in_use`. |
| A route is paused or edited while jobs run | A connection already open finishes. New connections use the new state; a paused route fails them. Idle pooled connections to the old address are closed. |
| The Stack restarts | Routes and rules come from the database. Every state starts `unknown`. A resumed job keeps its recorded route; if that route is gone the job fails. Relay tokens die with the processes that held them. |
| A per-call `egress` names a route with a typo | `unknown_route`. Never direct. |
| A site blocks one exit (403, 429, a sign-in wall) | The host rests under the existing quiet mode, whatever the route. Nothing is retried through another route. |
| The data folder is restored on another computer | Routes arrive, their proxies do not answer, and they turn `down`. Requests fail closed until the admin fixes or deletes them. |
| The secrets key changed | A login that no longer decrypts reads as "no login"; the route turns `needs_login`. |

## Storage, migration and backup

- Three new tables in `stack.db`: routes, rules and daily counters. A migration creates them
  and inserts the default rule. No existing setting is renamed or removed, so `RENAMED_KEYS`
  and `REMOVED_KEYS` do not change.
- First start after the update: no routes, one rule (`default` to `direct`), the same
  behaviour as before.
- Backup: `stack.db` and the keys folder are already declared precious, so routes, rules and
  encrypted logins are covered with no new declaration.
- The pin move from `core-v0.1.0` to the new core tag is its own commit with no behaviour
  change, so a regression points at one thing.

## Admin page

One new screen, **Network routes**, between Settings and Updates.

- **Routes.** One card per route: name, exit hint, a state badge in plain words ("Working",
  "Not checked yet", "Not answering", "Login refused", "Paused"), when it was last used, how
  many rules use it, and Test, Pause and Edit. The test shows its four results in place. A
  route on another computer over plain http shows the warning from "The hop to the proxy".
- **Rules.** A table: the default first, then one line per purpose with its plain label and a
  route picker, then host rules with Add. Each line has a "strict" switch. A line whose route
  is not answering says so on the line.
- **Use.** The counters for the last 7 days per route.
- **Empty state.** Two sentences on what a route is, an Add a route button and a link to the
  user page with the gluetun example.

Home's note on Stack-hosted screens says the admin page is read-only over Tailscale, so routes
are added on this computer or through Home.

## Tests

1. **Fail closed.** A route whose proxy is a closed port, and a local listener standing in for
   the destination. The request fails with `route_down` and the listener saw zero connections.
   Run for `egressFetch`, for the relay, and for each started program (yt-dlp, the sidecar, uv).
2. **No raw outbound call.** A scan of `backend/src` fails on a bare `fetch(`, a `fetch`
   default in a signature, or an import of `node:http`, `node:https`, `node:net`, `node:tls`,
   `node:dgram`, `Bun.connect` or `WebSocket` outside the door, the relay, `localFetch` and a
   short named list. The same scan run on a planted file must fail.
3. **Ambient proxy.** With `HTTP_PROXY` set to a listener, a direct fetch and a loopback call
   never touch the listener, and the health item is raised.
4. **Resolution.** A table of cases: call beats host, host beats purpose, purpose beats
   default, a strict rule refuses an override, a redirect to a ruled host changes route.
5. **Guard, route mode.** Each refused form is refused before the proxy sees a byte: private
   literals in every spelling, the internal name endings, a login in the URL, a redirect to a
   private address, more than five redirects.
6. **Secrets.** After create, edit, test and a failed job, no response, log line, job record,
   child argument list or child environment contains the route login.
7. **States.** Three proxy failures turn a route down, a destination 500 does not, two
   successes close the health item, a 407 gives `needs_login`.
8. **Quiet mode across routes.** A host resting after a 429 on one route is still resting on
   another.
9. **`file.download`.** The size cap with a missing or false `Content-Length`, the space
   check, a hostile file name, cancel, resume through the same route.
10. **Privacy rows.** The route returns `routes`, and a row whose purpose has a route no
    longer says "straight from this computer".

## Slices and rollout order

| Row | Size | What | Acceptance |
|---|---|---|---|
| EGRESS-01 | M | Spec records (`egress-route`, `egress-rule`, the purpose registry, `test_route`), the store, routes CRUD, the route test, route states and health items, the privacy `routes` data. | The four test checks each report a planted fault (dead port, wrong login, open proxy, a proxy that reaches a home address); tests 6 and 7 pass. |
| EGRESS-02 | M to L | Guard route mode in commons, tagged; the pin move as its own commit; `egressFetch` and `localFetch`; the environment scrub; every in-process site moved; the segments guard copy deleted. | Tests 1 (in-process), 2, 3 and 5 pass; a direct download and a segments fetch behave as before. |
| EGRESS-03 | M | Rules, resolution, `resolve`, per-call `egress` and `purpose` on jobs, the Network routes screen. | Test 4 passes; "all podcasts through one route" and a per-call override work by API and by the page, seen at a test proxy. |
| EGRESS-04 | M | The relay; yt-dlp, the ddgs sidecar and uv through it. Search waits for owner decision 6. | Test 1 passes for each program; one video through a chosen route and all searches through another are seen at two test proxies; test 8 passes. |
| EGRESS-05 | M | `file.download`. | Test 9 passes; a file arrives through a chosen route with the right `sha256`. |
| EGRESS-06 | S | Counters, `x-maipai-egress`, the Use panel. | Counters match a scripted run; no site name is stored with the setting off. |
| EGRESS-07 | S | Docs: dev page, `docs/integrations.md`, user page with a gluetun compose file, "use the route in your own browser", the user privacy page. | `scripts/check.sh --docs` passes, and a script ran the compose file and saw a public address different from the direct one. |
| EGRESS-08 | L, later, Home repo | Home renders routes and rules, sends per-feed and per-person `egress`, and moves its fetch sites to the door through `POST /stack/v1/egress/fetch`. The Stack's half of that route is built with it, after owner decision 7. | Own plan in Home. |

Order: 01, 02, 03 land in turn and change nothing for a household with no route. 04 and 05
can run side by side after 03. 06 and 07 close the Stack side. Nothing ships to the live hub
before 02's "behaves as before" check has run there.

## Verified (2026-11-28)

1. **Bun 1.4.3 `fetch` takes an HTTP proxy and refuses SOCKS5.** Measured against a loopback
   listener. `proxy: "http://..."` works; `socks5://` and `socks5h://` throw
   `UnsupportedProxyProtocol` and open no connection. A login in the proxy URL is sent as
   `Proxy-Authorization: Basic`. The installed types (`bun-types` 1.4.2) document `proxy` as
   a URL or `{ url, headers }`.
2. **The name goes to the proxy unresolved.** An http target is sent as `GET http://name/...`
   and an https target as `CONNECT name:443`, with a name that resolves nowhere. So the
   in-process path does not need a local lookup.
3. **Bun follows proxy variables in its environment.** With `HTTP_PROXY` set, a plain `fetch`
   to a public name and to `127.0.0.1` both went to the proxy; `proxy: ""` did not switch it
   off; `NO_PROXY` did; deleting the variables at run time did.
4. **ddgs 9.16.0 takes a proxy.** Read from the installed package: `DDGS(proxy=...)` falls
   back to the `DDGS_PROXY` variable and hands the proxy to every engine and to its `primp`
   2.0.1 client, for text, images, news, videos and books alike. Its client documents http,
   https and socks5. The proxy is fixed when a client is built, so a route per call means a
   client per route. Our sidecar calls `text` only.
5. **yt-dlp 2026.08.19 passes its proxy to ffmpeg only by environment.** Read from the tagged
   source (`downloader/external.py`): it sets `HTTP_PROXY` for ffmpeg, and for a SOCKS proxy
   it only warns. One more reason the first release is HTTP only.
6. **gluetun's proxy settings**, from its wiki: `HTTPPROXY=on`, `HTTPPROXY_LISTENING_ADDRESS`
   (default `:8888`), `HTTPPROXY_USER`, `HTTPPROXY_PASSWORD`; a SOCKS5 server exists too
   (`SOCKS5_ENABLED`, default port 1080). Its control server is on port 8000, every route
   needs authentication, `GET /v1/publicip/ip` returns `{"public_ip": "..."}`, and
   `PUT /v1/vpn/status` can stop the tunnel. The Stack therefore sends the one `GET` only.
7. **The code facts** in "What the code does today".

Sources: [gluetun wiki](https://github.com/qdm12/gluetun-wiki/tree/main/setup),
[yt-dlp 2026.08.19 source](https://github.com/yt-dlp/yt-dlp/blob/2026.08.19/yt_dlp/downloader/external.py).

## Still to verify (cheapest check each)

1. **Whether Bun also asks the local resolver** while a request goes through a proxy. Item 2
   shows it does not need to. Check: watch port 53 with `tcpdump` during one proxied fetch.
2. **ffmpeg behind the relay.** Check: one `media.fetch` of a stream that uses ffmpeg with
   the relay as proxy; every connection must appear at the relay, and with the relay closed
   the job must fail with no outside connection.
3. **uv through an authenticated HTTP proxy.** Check: one environment build with `HTTPS_PROXY`
   set to the relay.
4. **gluetun's default reach.** Whether a container with no `FIREWALL_OUTBOUND_SUBNETS` can
   reach a home address through its HTTP proxy. Check: route test check 4 against a fresh
   container.
5. **gluetun on a Mac.** It needs a Linux container runtime with a tunnel device. Whether
   Apple's `container` can run it is unknown. Check: start it once with the compose file's
   settings.
6. **The provider list.** Read from gluetun's wiki when EGRESS-07 is written, not before.
7. **Measured cost.** The same 200 MB file direct, through a proxy with no tunnel, and
   through a tunnel. "Direct adds nothing" and the relay's own cost are claims to measure
   in a bench note.
8. **The core pin move.** What else changed between `core-v0.1.0` and `core-v0.1.7`. Check:
   `bun run lint` (the typecheck) and the test suite on the bumped pin alone.

## What the review changed (2026-11-28)

- Rules are records, not settings: the setting shape cannot hold them.
- `resolve` no longer returns the proxy address or login. Home's routed fetches go through the
  Stack.
- The "one door" now covers programs the Stack starts, through the relay. The first draft
  covered only in-process `fetch`.
- The video case uses the existing `media.fetch` job. The first draft treated a video
  extractor as future work.
- The download job is a job kind with the existing folder rules, not a new route family, and
  it never installs anything.
- Search and rules swapped places in the slice order, because search routing needs rules.
- The reply header is `x-maipai-egress`, and the route login follows the LoRA key pattern.
- Receipts are counts by default.
- The promise text "nothing leaves the house" is not reworded by this plan.
- A sentence about an existing proxy for one app was removed: nothing in Home's code matches it.

## Owner decisions (open)

1. **AGENTS.md Limits** needs one line allowing the Stack to send its own outbound traffic
   through a proxy the person runs, and to run the loopback relay for its own programs.
   Needs `Owner-approved: <date>`. Blocks EGRESS-01.
2. **A VPN provider is a new outside party** on the privacy page. Needs a yes. Blocks
   EGRESS-01.
3. **Hosted browsing** is now its own plan with its own decisions.
4. **Client keys for other apps** (open in the admin-and-standalone plan) must exist before
   `file.download` is useful to a caller other than Home or the admin page.
5. **Direct fallback** per rule ("if vpn-1 is down use direct") for purposes such as update
   checks. Recommended: not in the first release. The default stays fail closed.
6. **Search through a proxy reverses a standing ruling.** The org third-party rules record
   the ddgs sidecar as "one fixed browser identity, no rotation, no proxies" (owner's ruling,
   2026-10-11). Routing searches needs that sentence changed to "one route the admin chose,
   never rotated". Blocks the search half of EGRESS-04.
7. **Home's routed fetches run inside the Stack** (`POST /stack/v1/egress/fetch`), so the
   Stack becomes the fetcher for those purposes. The alternative is that only work the Stack
   already does is routed and Home's own page reads stay direct. Recommended: the fetch route.
   Decided with EGRESS-08.
8. **Site names in receipts.** Recommended: off by default, as planned above.
