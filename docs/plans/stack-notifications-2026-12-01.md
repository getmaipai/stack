# Stack notifications: the Stack tells its operator (plan, 2026-12-01)

Status: rule change approved 2026-12-01 (Jesse in chat). Scope decided the same day: **admin only first**. The Stack notifies its own admin; recipient references (section 3, "With Home") are dropped from this build and stay a later proposal. Defaults for the open decisions were taken as recommended; where none was recommended the simplest was chosen (see "Decisions taken").

## Bottom line

Someone who runs the Stack without MaiPai Home must still hear that a model is down, the disk is full, an update is waiting or a
browser session needs them. Today they cannot: the Stack emits events and only Home turns them into notices. This plan moves the
**operator notification system** into the Stack: one event catalog, a small set of notifiers (admin page bell, Telegram, webhook,
ntfy, email), settings, delivery rules and a sent log. Home keeps everything about people: who gets what, on which of their
devices, their quiet hours, and every child rule. When Home is paired, Home hands the Stack opaque recipient references and the
Stack delivers to them without ever learning who a person is.

## Why this is a rule change

The "Ownership of fundamentals" table says the Stack owns "One SSE event feed" and Home owns "the notification system, its
audiences and channels". Integrations says "The Stack never notifies a person". A standalone Stack has no Home, so that rule leaves
it silent. The proposed wording is in "Rule change for Jesse to approve" at the end. This plan edits none of `RULES.md`, the table or
`AGENTS.md`.

## Supersedes

- The Home bridge in `backend/src/lib/stack/events.ts` (HOME-STACK-03, Home backlog): it stops being the only subscriber. Home keeps
  it for in-app notices and for `stack.restarting`.
- The part of the engine self-heal item in Home's backlog (the 2026-10-17 incident; engines restart themselves and say so) that has Home alone telling the person: the Stack now also tells its
  operator.
- The Home-only Telegram send for Stack-derived types, once a recipient is registered (phase 2).

## What stays true

- The Stack knows no people beyond its one admin. A recipient reference is a random string, not a person (see "Recipients").
- Network position never grants access. Every notification route needs the admin session or Home's token. App keys cannot reach them.
- Nothing leaves the house unless the admin turns a channel on. A fresh install has only the bell.
- Credentials live only in `lib/secrets` (encrypted, never returned by a route, never logged).
- The Stack never runs a VPN or a relay for the person. Notifiers send from the Stack, and may use a named egress route (see
  [egress-routes-2026-11-28.md](egress-routes-2026-11-28.md)); a route that is down fails closed.

## 1. The event catalog

One declaration, `backend/src/notify/catalog.ts`, a table of entries in the org declaration shape (`level`, `audience`, template,
actions), extended by `group`, `repeat`, `source`, `default_on` and `resolves`. Each entry:

| Field | Meaning |
|---|---|
| `id` | Stable id, `domain.what`, for example `disk.full`. |
| `source` | Where it comes from. Either a health code prefix from the attention registry (`disk-full`, `engine.crashed.`) or a feed event id (`browser.needs_person`). |
| `level` | The org's `immediate`, `time_sensitive` or `passive` (org `NOTIFICATIONS.md`). For a Health-backed entry it follows the item's own severity: `critical` and `error` are `immediate`, `warning` is `time_sensitive`, `info` is `passive`. The catalog holds no second severity scale and no second detector. |
| `audience` | Always `operator`, the org value for a product with no people. |
| `group` | A plain-word bucket (`engines`, `storage`, `updates`, `browser`, `hardware`, `network`), an additive field on the org declaration, used for per-person switches in Home. |
| `template`, `actions` | Plain words: what happened, then what to do. One fix, matching the Health item's fix. |
| `default_on` | Whether it notifies on a fresh install. |
| `repeat` | Reminder rule while still open (`never`, `daily`, `6h`), an additive field. |
| `resolves` | Whether a "back to normal" message follows. |

Rules:

- State-like conditions (low disk, engine stopped) come from the attention registry, so there is one source of truth for "what is
  wrong". The catalog adds no second detector. One-shot facts (update available, a hand-off opened) come from the event feed.
- Each catalog entry names exactly one source, so an update is never announced twice.
- A catch-all entry, `health.other`, covers any open Health item at `error` or `critical` that no entry names, so a new source
  never goes silent. Warnings and info need an entry to notify.
- Generated outputs, never hand-edited: `docs/notifications.md` (`bun run gen:notifications-doc`, same drift check as
  `docs/components.md`), `GET /stack/v1/notifications/catalog`, and the spec file `commons/spec/stack/notification-catalog.json`.
  The text for every entry is lint-checked: no em dash, an action present, under 200 characters. The one fix is the Health item's own fix.

Messages carry the catalog text plus the Stack's name and, for `browser.needs_person`, the site host. They never carry a prompt, a
file name, a job input, a page address beyond its host, or a person's name.

### First entries (item 7 of the brief)

| Entry | Source today | Health severity it follows | On by default |
|---|---|---|---|
| `disk.full` | health `disk-full` | the item's own severity | yes |
| `engine.down` | health `engine.crashed.<role>` and self-heal `gave_up` | error | yes |
| `engine.healed` | self-heal `healed` | info | no |
| `update.available` | health `stack-release.available`, `updates-available.*` | info | yes (daily digest) |
| `update.failed` | event `update.failed`, health `failed-swap.*`, `stack-release.update-failed` | critical | yes |
| `browser.needs_person` | event `browser.needs_person` (from `05b37fbb`), closes on `needed: false` | warning | yes |
| `memory.critical` | health `memory-critical` | error | yes |
| `download.failed` | health `downloads.*` | warning | yes |
| `hardware.alert` | health `care.alert.*`, `care.fan-stopped.*`, `care.device-missing.*` | critical, error | yes |
| `os-updates.security` | health `os-updates.security`, `os-updates.restart-needed` | warning | yes |
| `network.route-down` | health `egress-route.down.*` | error | yes |
| `notify.notifier-failing` | this system (see "Delivery") | warning | yes, bell only |
| `notify.no-channel` | this system | info | yes, bell only, snoozable |

## 2. Notifiers (channels)

A notifier is a named record the admin creates: `{ id, name, kind, state, last_used, available_to_home, settings }`, plus secrets
stored through `lib/secrets`. Same record shape as a connection (name, kind, state, last used; add, test, pause, remove).

| Kind | What the admin gives | Notes |
|---|---|---|
| `bell` | nothing | The inbox on the admin page and the header badge. Always exists, cannot be removed, 30 days of history. Never leaves the machine. |
| `telegram` | their own bot token (secret) and a chat id | Direct call from the Stack to Telegram's API, as Home's channel does today. The admin makes the bot with BotFather. |
| `ntfy` | server address, topic, optional access token (secret) | Meant for a server the admin runs. A public `ntfy.sh` address is allowed only if typed in, and the privacy row says "third party". |
| `webhook` | address, optional signing secret | One JSON POST per message, signed with HMAC-SHA256 when a secret is set. Private and loopback addresses are allowed (Home Assistant, a local script); link-local metadata addresses are refused. |
| `email` | SMTP host, port, user, password (secret), from, to | The admin's own mail server, TLS required. Later phase. |

Privacy:

- Every kind except `bell` is off until the admin adds and enables it. Adding one is the consent.
- `GET /stack/v1/privacy` gets one row per notifier kind: what leaves (the catalog text and the host named above), when (only on an
  event the admin left on), receiver (the admin's chosen service), and the setting that turns it off. A test guards that enabling
  a notifier adds its row and that no notifier sends while its row is off.
- Secrets never appear in a route answer (the admin page shows "set"), a log line, the sent log or an event. A test greps the log.
- `short_messages` per notifier (default on for Telegram and ntfy): sends only the title and fix, without the host.

## 3. Recipients

**Standalone.** The recipient is the one admin. Each notifier the admin adds is a destination. Nothing to configure beyond choosing
which events each notifier carries (default: every event that is on by default).

**With Home (later proposal, NOT in this build; Jesse chose admin only first).** Home never gives the Stack a person. It registers recipient references:

`PUT /stack/v1/notify/recipients/{ref}` (Home's token only) with
`{ destinations: [{ notifier, address }], groups: [ ... ], quiet?: { from, to }, enabled }`.

- `ref` is an opaque 16-character string Home makes (an HMAC of its person id under a Home-held secret). The Stack cannot reverse it
  and cannot tell two refs apart as one person or two.
- `notifier` names an admin-created notifier that has `available_to_home` on (default off). A person's chat id is the `address`
  for a Telegram notifier; the bot belongs to the admin, so a person's address is the only thing they bring.
- `groups` are catalog groups the reference wants. Per-event choice stays in Home's per-person screen as before (see "Migration").
- The Stack stores the address encrypted, shows the admin only a count and masked tails ("Recipient 3, Telegram ending 4821"), and
  deletes it on `DELETE /stack/v1/notify/recipients/{ref}` or when the pairing is removed.
- When a delivery to a reference fails three times, the Stack emits `notify.delivery_failed { ref, notifier }` on the feed. Home maps
  the ref back to the person and tells them in its own words.

**What crosses the link:** the opaque ref, a destination address (chat id, topic or mail address), catalog group names, optional
quiet hours as clock times. **What never crosses:** a name, a role, an age band, a child flag, a household, a device, a person id.
Quiet hours here are a clock window, not a person's setting. This is per-person routing held in the Stack, which edges past "no per-person
settings", so it is argued in the rule change and is a separate approval (open decision 11); phase 1 works without it. Home alone decides who is registered. It registers admins only for operator events and never registers a child.

## 4. Settings and the screen

- **Per-event and global switches** are `StackSetting` declarations (the existing shape, so Home's generic settings renderer draws
  them): `stack.notify.event.<id>` boolean, `stack.notify.digest_time`, `stack.notify.quiet_from`, `stack.notify.quiet_to`,
  `stack.notify.repeat_critical`. Declared once in `settings.ts`, never in Home.
- **Notifiers and recipients** are records, not settings, like connections.
- **One kit page,** `StackNotificationsPage` in `commons/ui` `src/stack/`, taking a `StackClient`. It copies
  **`StackConnectionsPage`** for the notifier list (add, test, pause, remove, state, last used) and uses the generic settings
  renderer already in the kit for the event table. Tabs: **Channels**, **Events**, **Sent** (the log). The admin shell mounts it and
  Home mounts the same component with `mode: "home"`, which hides the bell inbox and the Sent tab (Home's own center already shows the notice, so the same event never appears twice), from `commons/spec/stack/screens.json`, new entry `notifications` (group `maintain`, kit
  `StackNotificationsPage`). No admin-only screen. The bell badge in the admin header reads `GET /stack/v1/notify/inbox/summary`.
- Home gets no screen, record or forwarder for any of this. Its one addition is the per-person part (item 6).

## 5. Delivery

A module `backend/src/notify/` listens to the in-process `emit` and to the attention registry's open and close transitions.

1. **Match.** The entry is looked up by source. If the event is off, stop.
2. **Dedupe.** One open notice per `entry id + subject` (for example `engine.down` + `chat`). A repeat while open sends nothing,
   except the entry's `repeat` rule.
3. **Flap guard.** The same key may open three times in an hour; the fourth sends one "keeps happening" message and then waits.
4. **Hold.** Quiet hours hold everything below `critical` until they end. `info` entries and anything marked digest go into one daily
   message at `digest_time` (default 09:00 local).
5. **Fan out.** To every enabled notifier that carries the entry and to every matching recipient reference.
6. **Retry.** Three attempts at 30 seconds, 2 minutes and 10 minutes. After three failed messages in a row a notifier gets the Health
   item `notify.notifier-failing.<name>` (warning), delivered through the other notifiers and the bell.
7. **Cap.** At most 20 messages per notifier per hour; extras collapse into one "N more" message.
8. **Close.** When the condition clears, entries with `resolves` send one "back to normal" to the same notifiers.
9. **Log.** Table `notify_log`: time, entry id, key, notifier name, recipient ref (hash, never the address), result, attempts, error
   code. No message body. Kept 30 days. `GET /stack/v1/notify/log`.
10. **Test.** `POST /stack/v1/notify/notifiers/{id}/test` sends "Test from <Stack name>" and returns `{ ok, why }`. `why` says what
    went wrong and the fix ("Telegram refused the bot token. Paste a new one from BotFather.").

A headless install that never adds a channel gets the info item `notify.no-channel`: "Nothing outside this page can reach you yet.
Add Telegram, ntfy or a webhook." Snoozable.

## 6. Migration of Home (no regression)

Home today has types in `lib/notificationTypes.ts`, a household Telegram bot token, a per-person chat id and a per-type key
`notifications.<type>.telegram` (default off). Its bridge turns four feed events into admin notices.

**Moves to the Stack (operator events about the engine layer):** `engines.update_available`, `engines.update_applied`,
`engines.update_failed`, `engines.problem`, `stack.engine_healed` and the Stack's side of `repairs.*`. Each
becomes a catalog entry. `stack.restarting` stays in Home: Home raises it when the Stack has gone silent, which the Stack cannot report itself. The disk warning (`storage.disk_warning`) moves only if it is the Stack's disk; the
Home build step must check which disk it measures.

**Stays in Home:** every type about people or the household (`safety.*`, `child.*`, `person.*`, `approvals.*`, `remind.*`,
`media_time_up`, `file.*`, `project.*`, `memory.*`, `backups.*`, `robot.*`, `people.*`, Home's own `updates.available`,
`jobs.admin_stopped`) and `model.download_ready` and `model.download_failed`, because they answer one person's request.

**How it switches over:**

1. Home's bridge keeps raising the in-app notice for these events (so Home's center, Go and the robot still show them).
2. Home registers each admin who had a Telegram chat id as a recipient reference, with the groups their old toggles imply. Old
   toggles `notifications.engines.problem.telegram` and the like keep working: Home keeps the old-type to group mapping inside this one migration
   step (not in the spec), so the spec carries no migration field.
3. Once a recipient is registered and the admin has enabled a Telegram notifier that is `available_to_home`, Home stops sending
   Telegram for those types itself. Until then Home keeps sending. A per-type check prevents a double message.
4. The household bot token: separate by default (see open decision 2).

Home's per-person screen stays Home's: the person's own address and their group switches. That is the per-person access part rule 3
allows. Home's quiet hours and digest still apply to Home's own types.

## 7. Spec and contract

Spec first (`commons/spec/stack`): `notification-catalog`, `notifier`, `notify-recipient`, `notify-log-entry`, and event
`notify.delivery_failed`. Routes under `/stack/v1/notify/*` (notifiers, recipients, inbox, log, test) and `/stack/v1/notifications/catalog`.
All Zod-typed and in the generated OpenAPI. `docs/integrations.md` gets a "Notifications" section and the table of events loses
"Home maps it to" wording that says Home is the only subscriber.

## 8. Build order

Each step is one action, sized for Codex or the local coder. A test name follows each step. Steps 1 to 3 are in `commons`; the rest
are in the Stack unless marked.

1. Spec: add `notification-catalog.schema.json` and `notifier.schema.json`. Test: `commons/spec` `notifySchemas.test.ts`.
2. Spec: add `notify-recipient` and `notify-log-entry` schemas and the `notify.delivery_failed` event. Test: same file, recipient cases.
3. Kit: add `StackNotificationsPage` (copy `StackConnectionsPage`) with fake data in `fakeStackClient.ts`, and the `screens.json`
   entry. Test: `StackNotificationsPage.test.tsx` (lists, adds, tests, pauses, removes).
4. Stack: `notify/catalog.ts` with the first entries and the catch-all, plus `gen:notifications-doc` and its drift check. Test:
   `notifyCatalog.test.ts` (every entry has text, fix and one source; catch-all; doc drift).
5. Stack: tables `notifiers`, `notify_recipients`, `notify_log`, `notify_inbox` (Drizzle) and the store over `lib/secrets`. Test:
   `notifyStore.test.ts` (secrets encrypted, never returned).
6. Stack: the matcher and dedupe over `emit` and the attention registry, with the bell notifier only. Test: `notifyMatch.test.ts`
   (one open notice per key, flap guard, close sends resolve).
7. Stack: hold rules (quiet hours, digest, cap). Test: `notifyHold.test.ts`.
8. Stack: Telegram notifier with retry and test route, over an injected fetch. Test: `notifyTelegram.test.ts` (retry schedule,
   revoked token gives the fix text, secret never in the log).
9. Stack: ntfy and webhook notifiers (HMAC signing, metadata address refused). Test: `notifyWebhook.test.ts`, `notifyNtfy.test.ts`.
10. Stack: routes `/stack/v1/notify/*` and `/stack/v1/notifications/catalog` with admin-or-Home auth, none for app keys. Test:
    `notifyRoutes.test.ts` (401 without a session, 403 for an app key, recipient routes Home-only).
11. Stack: privacy rows for each notifier kind, guarded. Test: `notifyPrivacy.test.ts` (row appears with the notifier, nothing sends
    when off).
12. Stack: settings declarations for events and globals, and the `notify.no-channel` and `notify.notifier-failing` items. Test:
    `notifySettings.test.ts`.
13. Stack: wire the first catalog entries from `browser.needs_person`, `update.failed`, and the Health prefixes. Test:
    `notifyEntries.test.ts` (one case per entry, from its real source).
14. Stack: email notifier. Test: `notifyEmail.test.ts` against a local fake SMTP server.
15. Home: mount the page through `screens.json` (no new Home code beyond the menu entry) and keep Home's own per-person delivery unchanged. Test: `screens.json` entry resolves to `StackNotificationsPage` in Home's menu test.
16. Docs: `docs/integrations.md` Notifications section and the user page on adding a Telegram bot. Check: `scripts/check.sh --docs`.

Verification before "done": a standalone Stack with a real Telegram test bot gets a message when a stand-in engine is stopped, once,
and a second one on recovery; screenshot of the page opened and judged.

## Decisions taken (2026-12-01)

Approved by Jesse in chat: the rule change, and admin only first (no recipient references in the Stack). Defaults as recommended for
decisions 3 to 5, 7 to 9 and 11. Decision 6 (egress): notifiers send direct, with the named egress route as an optional per-notifier
setting. Decision 10 (email): email is built with the other channels, not later. Decision 2: a separate Stack bot. `storage.disk_warning`
measures the hub's own storage (Home `lib/storage.ts`, only when it is not Stack-owned), so it stays in Home.

## Open decisions for Jesse (as asked; answers above)

1. Approve the rule change below (the architect gate rules NEEDS-RULE-CHANGE).
2. Telegram bot: the admin makes a separate bot for the Stack (recommended, nothing shared), or Home copies its household bot token
   to the Stack once with the admin's click.
3. Home recipients may use a Stack notifier only when the admin ticks "available to Home" on it (default off, recommended).
4. Message detail on channels that leave the house: short by default, without the site host (recommended), or full.
5. Notifier traffic goes direct by default, with an optional named egress route per notifier (recommended).
6. A typed-in public `ntfy.sh` address is allowed and labelled third party (recommended), or only a server the admin runs.
7. Webhooks may point at private and loopback addresses (recommended, for Home Assistant), with link-local metadata addresses refused.
8. The catch-all for unlisted `error` and `critical` Health items is on (recommended).
9. Email arrives in the last phase (recommended), or with the first three channels.
11. Approve phase 2 (recipient references held in the Stack), or keep external delivery for people in Home and have the Stack serve only its own admin (the smaller change).
10. Home never registers a child as a recipient, and registers admins only for operator events (recommended, a Home rule the Stack
    cannot check).

## Rule change for Jesse to approve

Proposed edits, not applied. Each commit carries `Owner-approved: <date>`.

1. `AGENTS.md`, "Ownership of fundamentals", row **Notifications** becomes:

   | Notifications | The operator notification system: the event catalog, notifiers (bell, Telegram, ntfy, webhook, email), settings, delivery, the sent log and the admin inbox. Also the one SSE event feed. Delivers to the admin, and to recipient references Home registers | The notification system for people and the household: audiences, each person's channels and address, their quiet hours, child rules, Home's own types. Registers recipient references with the Stack |

2. `AGENTS.md`, "Limits": add one sentence: "The Stack notifies its own admin and the recipient references a paired Home registers; a
   reference is an opaque string, never a person, and the Stack stores no name, role or age band."
3. `docs/integrations.md`, "The event feed": replace "The Stack never notifies a person; Home's notification system ... is the only
   thing that does, and it is the one subscriber" with "The Stack notifies its operator (see Notifications). Home remains the only
   system that notifies people."
4. Org `NOTIFICATIONS.md`: replace "has no channels, audiences or history of its own" with the split above, and keep "ntfy joins it
   on the Stack" as the first channel built after Telegram.

Does not change: the Stack knows no people, loopback and token rules, "nothing leaves the house", Home's per-person screen.
