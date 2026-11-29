import { StackConnectionsPage } from "@maipai/ui/src/stack/StackConnectionsPage";
import { AppKeys } from "./AppKeys";
import type { Notify } from "./screens";
import type { AdminStackClient } from "./stackClient";

/**
 * Connections (CONN-UI-02): the shared Connections page from `@maipai/ui`, the same component Home shows. It holds paired Homes, MCP servers and the
 * network routes. The admin page adds only what Home does not have, as an extra section: the keys other programs use to call the Stack.
 */
export function ConnectionsScreen({ client, notify }: { client: AdminStackClient; notify: Notify }) {
  return <StackConnectionsPage client={client} extraSections={[{ id: "app-keys", title: "App keys", content: <AppKeys notify={notify} /> }]} />;
}
