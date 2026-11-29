# Connections managed in the Stack, drawn by Home (plan, 2026-11-28)

Status: plan only, nothing built. Owner direction 2026-11-28 (Jesse, in chat): the Stack holds
all connection management, and Home has no screens of its own for it. Home shows whatever UI the
Stack declares, the way it shows models.

## Bottom line

1. **One connections list in the Stack.** Paired Homes, custom MCP servers and egress routes
   (proxies, including one on the owner's tailnet) are kinds of one list. Each entry has a kind,
   a name, a state, a last-used time and a test, pause, resume and remove action.
2. **The Stack declares the screen as data.** Each kind publishes its fields (type, label, help,
   secret or not), its actions and its state wording, once, in the Stack. A new kind adds a
   declaration and no Home code.
3. **Home renders the declaration.** Home's generic renderer (the one it uses for Stack settings
   and models) draws the list and the add and edit forms. Home keeps no connection record, no
   per-kind screen and no list of kinds. The standalone admin page draws the same declaration.
4. **Tailscale is an address, not a controller.** A route may point at a proxy on the owner's
   tailnet. The Stack never starts, stops or configures Tailscale and never picks an exit node.
   The viewer stream to a person is a separate hop (Stack to Home to the person) and already uses
   the tailnet when an admin enables it.

## Slices

| Slice | Size | What |
|---|---|---|
| CONN-UI-01 | M | Spec first (`commons/spec`): a connection-kind declaration (fields, actions, state wording). Then `GET /stack/v1/connections/kinds`. |
| CONN-UI-02 | M | Fold egress routes into the connections list as kind `proxy_route`; keep `/stack/v1/egress/*` as aliases so nothing breaks. Rules stay a Stack setting declared the same way. |
| CONN-UI-03 | S | Admin page draws the list from the declarations and the Network routes screen becomes that renderer. |
| CONN-UI-04 | M, Home repo | Home's generic renderer shows the kinds declaration; no Home route record. This replaces EGRESS-08's separate Home screens. |

Shared record changes go spec first, then Stack, then Home (org rule). Open: whether the rules
editor fits the generic field vocabulary or needs one new field type (a table of rows).
