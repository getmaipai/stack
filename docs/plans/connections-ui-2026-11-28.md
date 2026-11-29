# Connections and network routes: one Stack screen, shown in Home (plan, 2026-11-28)

Status: CONN-UI-01 and 02 built 2026-11-29 (`commons/ui` 0.5.811, `commons/spec` 0.1.504, admin mounts it); CONN-UI-03 is the Home repo's slice. Owner direction 2026-11-28 (Jesse, in chat): the Stack manages
its infrastructure and owns the management pages. Home reuses the Stack's pages to view and change
Stack data, exactly as it does for models. Home gets no screen of its own for this.
First draft of this note invented a "declared UI" layer; Jesse corrected it, and it is replaced by
the pattern that already exists.

## The pattern that exists (read from the code and Home's STACK-MENU-SYNC-01 note)

- A Stack screen is a kit page in `commons/ui` `src/stack/` that takes a `StackClient` (today:
  `StackModelsPage`, `StackDrives`, `StackLicences`, `StackLorasPage`).
- The Stack's admin page (`stack/admin-ui`) mounts the page over its own client. Home mounts the
  same component over Home's pass-through to `/stack/v1/*`. No Home copy of the screen, no Home
  record, no `className` wrapper.
- The menu is data: `commons/spec/stack/screens.json` lists each screen (id, label, group, `kit`
  page name). Home's Stack section draws one tab per entry. A screen with `kit: null` shows only
  an "Open in Stack admin" button.

## Where egress stands against it

`admin-ui/src/NetworkRoutesScreen.tsx` is admin-only, so Home can show only a link for it. The
connections list (paired Homes, MCP servers) is in the same state ("Connections" has no kit page).

## Plan

1. **CONN-UI-01:** move the Network routes screen into the kit (`StackNetworkRoutes`, a
   `StackClient` method set for routes, rules, purposes, test and usage). Admin-ui mounts it.
2. **CONN-UI-02:** one Connections kit page for both lists: paired Homes and MCP servers (the
   existing records) and proxy routes, as sections of one screen. Add `connections` to
   `screens.json` with that `kit` name.
3. **CONN-UI-03 (Home repo):** Home's Stack section mounts the page from `screens.json` over its
   pass-through; the forwarder gains the egress routes. No Home screen, no route record in Home.
   This replaces the separate Home screens EGRESS-08 assumed.

Order: kit page first (commons), then Stack admin, then Home. No new rule: it is the pattern
already approved for Models, Drives, Licences and Styles.

## What each screen copies (decided before building, 2026-11-29)

- **`StackNetworkRoutes`** copies `StackLorasPage`: a list of cards with row actions (Test, Pause, Edit, Delete), an add and edit dialog like
  `EditLoraDialog`, a confirm dialog like `PurgeLoraDialog`, one notice line, and the kit `StackClient` namespace pattern (`client.egress`, like
  `client.loras`). The login is write-only: the row says "Login saved" and never the secret.
- **`StackConnectionsPage`** copies `StackModelsPage` for the shell (sections, and `extraSections` for what only a host has) and `StackLorasPage` for
  the record rows. It has three sections: paired Homes, MCP servers, then `StackNetworkRoutes`. It draws no title; the host shell supplies it
  from `screens.json`. The admin page adds the app keys as its extra section; Home has no such section. There is one screen (`connections`):
  the separate admin-only "Network routes" screen is removed.
- No new UI mechanism, no Home record, no per-feature forwarder.

## Tailscale

A route may point at a proxy on the owner's tailnet (its address is just the proxy URL). The Stack
never starts, stops or configures Tailscale and never selects an exit node. The viewer stream to a
person is a separate hop (Stack to Home to the person); it uses the tailnet when an admin enables
that listener.
