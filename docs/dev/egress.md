---
type: explanation
audience: developer
---

# Network routes

Network routes choose which HTTP proxy carries Stack web requests. The Stack stores routes and rules, applies them in one request door, and refuses a request when its selected route cannot carry it.

## Model

A route is an HTTP proxy record with a unique name, URL, optional login, optional exit hint and paused state. Login and status keys are write-only; the API never returns them. The Stack does not start or control the proxy or its VPN.

A rule matches one of three things:

- `default`: always present and initially set to `direct`.
- `purpose`: a declared purpose such as `search`, `podcast.episode` or `file.download`.
- `host`: an exact host or `*.suffix` pattern.

Rules may be strict. A strict purpose rule refuses a call-level route choice that differs from the rule. The purpose registry is declared in `backend/src/egress/types.ts`.

## Resolution order

The resolver in `backend/src/egress/resolve.ts` checks, in order:

1. The call's `egress`, unless a strict purpose rule locks it to another route.
2. A host rule for the known destination. An exact host wins; otherwise the longest matching suffix wins.
3. A rule for the call's purpose, then a rule for the job's default purpose.
4. The default rule, or `direct` if no default is present.

An unknown or paused selected route is refused. For a redirect, the door resolves the next hop again. A call-level route continues to cover each hop. Route failures never switch to direct.

## The door and relay

`egressFetch(purpose, url, options)` is the door for in-process requests. A direct request uses the current guard path; a routed request uses Bun's HTTP proxy support and follows redirects by hand. The door adds `x-maipai-egress` to the response with the route name or `direct`. `localFetch` is separate and only accepts loopback or explicitly configured hosts. It never uses a proxy.

There is no egress relay in `backend/src/egress/` today. Child programs therefore do not receive a Stack-managed proxy path through this feature. In particular, yt-dlp, ffmpeg and uv are not wired to a relay. The current code scrubs proxy environment variables from managed environments.

## HTTP API

All paths below are under `/stack/v1/egress`. They use the existing authenticated control surface. Examples use loopback and placeholder route IDs or names.

List routes:

```sh
curl http://127.0.0.1:PORT/stack/v1/egress/routes
```

Create a route. Replace the address and placeholder values. A login is optional.

```sh
curl -X POST http://127.0.0.1:PORT/stack/v1/egress/routes \
  -H 'content-type: application/json' \
  -d '{"name":"vpn-one","url":"http://192.0.2.10:8888"}'
```

Read, change or delete a route by its ID or name:

```sh
curl http://127.0.0.1:PORT/stack/v1/egress/routes/ROUTE_ID
curl -X PATCH http://127.0.0.1:PORT/stack/v1/egress/routes/ROUTE_ID -H 'content-type: application/json' -d '{"paused":true}'
curl -X DELETE http://127.0.0.1:PORT/stack/v1/egress/routes/ROUTE_ID
```

Pause or resume a route:

```sh
curl -X POST http://127.0.0.1:PORT/stack/v1/egress/routes/ROUTE_ID/pause
curl -X POST http://127.0.0.1:PORT/stack/v1/egress/routes/ROUTE_ID/resume
```

Test a route. The optional test URL must be a public web address.

```sh
curl -X POST http://127.0.0.1:PORT/stack/v1/egress/routes/ROUTE_ID/test \
  -H 'content-type: application/json' -d '{"test_url":"https://example.com/"}'
```

List rules, set a purpose rule, or remove one by its match:

```sh
curl http://127.0.0.1:PORT/stack/v1/egress/rules
curl -X PUT http://127.0.0.1:PORT/stack/v1/egress/rules -H 'content-type: application/json' -d '{"match":{"kind":"purpose","purpose":"search"},"route":"vpn-one","strict":false}'
curl -X DELETE 'http://127.0.0.1:PORT/stack/v1/egress/rules?match=purpose%3Asearch'
```

The default rule cannot be deleted. Change its route with `PUT` and `{"match":{"kind":"default"},"route":"direct"}`.

List purposes and dry-run resolution:

```sh
curl http://127.0.0.1:PORT/stack/v1/egress/purposes
curl 'http://127.0.0.1:PORT/stack/v1/egress/resolve?purpose=search&host=example.com'
```

## Route test

The test returns four checks:

| Check | What the code checks |
|---|---|
| The proxy answers | TCP connection to the proxy address within five seconds. |
| A site loads through it | A `HEAD` request to the test URL through the route, with a ten-second limit. |
| The login is needed | If a login is stored, a request without it checks whether the proxy still answers. If no login is stored, the check says there is nothing to compare. |
| The proxy cannot see the home network | If the proxy address itself is private, the test requests that address through the proxy. An answer raises a warning. No answer is explicitly not proof. If the proxy address is public, the check is skipped. |

The test does not probe the host's gateway or prove that the proxy cannot reach other home addresses. On gluetun, remove the home network from `FIREWALL_OUTBOUND_SUBNETS` yourself.

## Jobs and response header

`POST /stack/v1/jobs` accepts `egress` and `purpose` for `media.segments`, `media.fetch` and `file.download` where supported by each job input. `file.download` defaults its purpose to `file.download`; the segments worker accepts a purpose and route. `media.fetch` does not yet use the egress door. Check each job schema before sending these fields.

Responses produced by `egressFetch` carry `x-maipai-egress: <route name>` or `x-maipai-egress: direct`. The `file.download` job result also records its route. This header is not added to every Stack response.

## Refusals

These messages and statuses come from `backend/src/egress/types.ts`. Route handlers may also return a generic 500 if a route change fails unexpectedly.

| Status | Code | Message |
|---:|---|---|
| 422 | `unknown_route` | No route is named `<name>`, so nothing was sent. Pick a route from Network routes, or send `direct`. |
| 409 | `route_paused` | The route `<name>` is paused, so nothing was sent. Resume it in Network routes or pick another route. |
| 503 | `route_down` | The route `<name>` does not answer, so nothing was sent and no direct connection was tried. Check that its proxy is running, then press Test. |
| 503 | `route_login_refused` | The proxy for `<name>` refused the login. Enter its user name and password again in Network routes. |
| 409 | `route_in_use` | `<name>` is used by `<count>` rules. Move those rules to another route or to direct, then delete it. |
| 422 | `egress_locked` | `<purpose>` must use `<name>` because that rule is strict. Send no route, or change the rule. |
| 422 | `private_target` | That address is inside the home network. The Stack does not send home-network addresses through a route. |
| 422 | `unsupported_proxy` | Only HTTP proxies work today. Use the proxy's HTTP port (8888 on gluetun). |
| 422 | `unknown_purpose` | No purpose is named `<purpose>`. Read the list at `/stack/v1/egress/purposes`. |
| 502 | `redirect_refused` | The site redirected to an address the Stack does not fetch. Nothing more was sent. |
| 507 | `download_too_large` | The file is larger than the `<limit>` limit. Raise the limit in Settings or send `max_bytes`. |
| 507 | `no_space` | This computer has too little free space for the file. Free some space and try again. |
| 422 | `invalid_route` | That is not a web address. Use the form `http://192.0.2.10:8888`. |

## Not built yet

- The egress relay for child programs, including yt-dlp, ffmpeg, uv and search sidecars. Sandbox machines have their own website proxy (see the sandbox website allowlist in `docs/dev.md`); it connects directly and does not use routes yet.
- Route byte counters and retained per-route receipts.
- A route status API check using the optional status URL and key.
- The gateway probe and a conclusive check that the proxy cannot reach the home network.
- Home's routed page reads and its `POST /stack/v1/egress/fetch` call.
- `media.fetch` routing through the door. The plan's per-job route behavior is not complete for this job.
- Search-sidecar route selection through a relay.

See the [network routes plan](../plans/egress-routes-2026-11-28.md) for the design and remaining work.
