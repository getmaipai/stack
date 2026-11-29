import { StackBrowserPage } from "@maipai/ui/src/stack/StackBrowserPage";
import type { AdminStackClient } from "./stackClient";

/**
 * Browser (the hosted browser): the shared Browser page from `@maipai/ui`, the same component Home shows. The Stack admin is the Stack's own
 * admin session, so every control is on. The page writes its own controls; the shell supplies the title.
 */
export function BrowserScreen({ client }: { client: AdminStackClient }) {
  return <StackBrowserPage client={client} />;
}
