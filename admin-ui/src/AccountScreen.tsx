import { StackAccountPage } from "@maipai/ui/src/stack/StackAccountPage";
import type { AdminStackClient } from "./stackClient";

/**
 * Account: the shared Account page from `@maipai/ui`, which changes the one admin password through `POST /stack/v1/admin/password`.
 * It is the Stack admin's own account, so Home's adapter has no `account` and shows a plain line instead. The shell supplies the title.
 */
export function AccountScreen({ client }: { client: AdminStackClient }) {
  return <StackAccountPage client={client} />;
}
