// Shared fixtures for the notification engine tests: fake clock, fake sender, clean tables.
import { db } from "@/db";
import { notifiers, notifyInbox, notifyLog, notifyOpen } from "@/db/schema";
import * as engine from "@/notify/engine";
import * as store from "@/notify/store";
import type { SettingValue } from "@/settings";

export interface Harness {
  clock: { t: number };
  sent: Array<{ notifier: string; text: string; kind: string }>;
  settings: Record<string, SettingValue>;
  failing: { on: boolean };
  raised: string[];
  resolved: string[];
}

export function setup(start = new Date(2026, 11, 1, 12, 0, 0).getTime(), withNotifier = true): Harness {
  engine.__resetNotifyForTests();
  db.delete(notifyInbox).run(); db.delete(notifyLog).run(); db.delete(notifyOpen).run(); db.delete(notifiers).run();
  if (withNotifier) store.createNotifier({ kind: "webhook", name: "hook", config: { url: "https://example.com/h" }, short_messages: false });
  const h: Harness = { clock: { t: start }, sent: [], settings: {}, failing: { on: false }, raised: [], resolved: [] };
  engine.startNotify({
    now: () => h.clock.t,
    setting: (key) => h.settings[key],
    stackName: () => "Test Stack",
    raiseNotifierFailing: (name) => { h.raised.push(name); },
    resolveNotifierFailing: (name) => { h.resolved.push(name); },
    senders: [{
      kind: "webhook",
      send: async (notifier, message) => {
        if (h.failing.on) return { ok: false, code: "refused", why: "no" };
        h.sent.push({ notifier: notifier.name, text: message.text, kind: message.kind });
        return { ok: true };
      },
    }],
  });
  return h;
}

export async function step(h: Harness, ms: number): Promise<void> {
  h.clock.t += ms;
  engine.tick();
  await engine.settled();
}
