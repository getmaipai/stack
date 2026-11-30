# Needs attention: one registry for every source (2026-11-30)

Question: why did pending OS updates, a missing eGPU and a full disk not make the Stack say "needs attention"? Cause: the Health
list only knew what each module raised by hand, the headline ignored warnings, and low disk existed only as a synthetic line in the
status call (so the Health screen said "All clear" while the Overview said "needs attention").

## Design

- `backend/src/lib/attention.ts`: a registry. A provider is `{ id, prefix, intervalMs?, collect(ctx) }` and returns plain problems
  `{ code, severity, title, text, cause, fix?, snoozable? }`. The registry raises them into the Health table, resolves any open item
  under the provider's prefix that is no longer reported, honours a one-day snooze (`meta` row, only for items marked snoozable),
  and sweeps on a one-minute timer plus whenever the health list or the status is read. A source that cannot be read keeps its last answer.
- `backend/src/lib/attentionProviders.ts`: the sources, each a factory over a small data view so tests pass fake inputs. Adding a
  source is one factory and one entry in `defaultProviders`. No screen, route or event changes.
- Severity: `critical`, `error`, `warning` = a person should do something (headline "Something needs attention", red pill). `info` =
  good to know (quiet badge, never counted). One rule everywhere: needs attention = every open item that is not `info`.
- One fix per item: a Stack action, or `open_screen` + `screen` (an id from `commons/spec/stack/screens.json`).
- Event: the existing `health.changed` now carries `needs` and `info` counts and may have severity `info`, so Home raises one notice.
- Spec (commons `spec-v0.1.513`): health-item gains severity `info`, fix action `open_screen` with `screen`, optional `snoozable`;
  stack-event `health.changed` gains `info` severity and the counts. Routes: `POST /stack/v1/health/{code}/snooze` (404 when not snoozable).
- Screens: the Health page and Overview live in `admin-ui` today (no `StackHealthPage` in the kit yet); moving Health into
  `commons/ui` `src/stack/` is a separate step (see follow-ups).

## Review of every condition

| Condition | Source | Severity | One fix | Before | Now |
|---|---|---|---|---|---|
| Engine crashed, stopped, post-load check failed | supervisor, selfHeal | error | Restart engine | wired | wired |
| Engine update swap failed | updates/engines | critical | Roll back | wired | wired |
| Model update failed or needs repair | updates/models | warning, error | Try again | wired | wired |
| Component or model download failed | components | warning | Try again | wired | wired |
| Memory pressure, watchdog findings | governor, memoryWatchdog | warning, critical | Free memory | wired | wired |
| App key throttled or revoked but in use | appKeys | warning | none | wired | wired |
| Drive missing, search service, Python, checksums | driveRemount, ddgs, managedPython, modelStore | warning, error | Try again | wired | wired |
| Low disk | hardware probe | warning | Free space (Models) | status line only, not in Health | `disk-full` provider |
| Security OS updates waiting | osupdates | warning | Open Computer updates | no | `os-updates.security` |
| Routine OS updates | osupdates | info | Open Computer updates | no | `os-updates.available` |
| Restart needed after an OS update | osupdates | warning | Open Computer updates | no | `os-updates.restart-needed` |
| Installing updates is on but the root helper is missing | osupdates | warning | Open Computer updates | no | `os-updates.helper-missing` |
| Newer Stack release | selfUpdate | info | Open Stack version | pill only | `stack-release.available` |
| Last Stack update failed or was undone | selfUpdate | warning | Open Stack version | no | `stack-release.update-failed` |
| Engine or model with a newer pinned build | catalog | info | Open Updates | no | `updates-available.engines`, `.models` |
| Download needs a Hugging Face token | jobs | warning | Open Models | no | `downloads.needs-token` |
| Download stalled | jobs | warning | Open Models | no | `downloads.stalled` |
| Setting saved but waiting for a restart | settings | warning | Open Settings | no | `settings-restart.needed` |
| Tailscale asked for but no address | adminAccess | warning | Open Settings | no | `settings-admin.tailscale-no-address` |
| Egress route down | egress | error | Open Network routes | no | `egress-route.down.<name>` |
| Egress route needs a sign-in | egress | warning | Open Network routes | no | `egress-route.login.<name>` |
| Temperature or other sensor past its limit | care | critical, warning | Open Hardware | no | `care.alert.<sensor>` |
| Fan reads 0 while the machine is at 75 C or more | care | error | Open Hardware | no | `care.fan-stopped.<fan>` |
| eGPU (any external device) seen before and now gone | care | error | Open Hardware | no | `care.device-missing.<id>` |
| Control differs from automatic and the Stack did not set it (power limit) | care | info | Open Hardware | no | `care.control-changed.<id>` |
| Hardware control on but helper missing | care | warning | Open Hardware | no | `care.helper-missing` |

Snoozable (one day): everything `info`, restart needed, security updates, helper missing, update failed, a missing
external device, a warning-level sensor. Never snoozable: critical sensors, fan stopped, engine and download failures, low disk.

## Not wired, and why

- Backups: the Stack only declares precious state; Home takes and checks backups, so a failed backup is Home's notice.
- Admin password never changed from a generated one: not detectable.
- Care providers that cannot read (for example no NVIDIA card on a Mac): normal, not a problem.
- Update check not run for days: being offline is normal; the Stack version page shows "last checked".
- Egress route "unknown": it has not been tried yet.

## What Home must do (Home is not edited here)

1. Treat severity `info` as non-alarming: no red badge, no push. Count only `needs` for the Repairs badge.
2. Handle fix action `open_screen`: open the Stack screen named in `fix.screen` from the Stack menu (`screens.json`) instead of calling `/fix`.
3. Show a "Remind me tomorrow" button when `snoozable` is true and call `POST /stack/v1/health/{code}/snooze`.
4. On `health.changed`, raise or clear its own notice from `needs` and `info`.
5. Bump the `@maipai/spec` pin to `spec-v0.1.513`.

## Follow-ups

- Done 2026-11-30: the Health page is the kit page `StackHealthPage` (`commons/ui` 0.5.840, `screens.json` names it, spec 0.1.514). The Stack admin
  mounts it (`admin-ui/src/App.tsx`, over `StackClient.health`); Home mounts the same page over `/api/stack/health` in Settings, Stack, General
  (inline under the status line) and Monitor. The admin change needs the next Stack release (0.3.2); not cut here.
- Version: this is a feature, so the next release is 0.3.0 (0.2.8 if Jesse prefers patch numbers). Not cut here.
