// The one set of senders the engine and the test route share; tests swap it for fakes.
import type { Sender } from "./engine";
import { makeSenders } from "./senders";

let shared: Sender[] | null = null;
export function sharedSenders(): Sender[] {
  shared ??= makeSenders();
  return shared;
}
export function __setSendersForTests(senders: Sender[] | null): void { shared = senders; }
