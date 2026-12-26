// The hub's start path over a fake browser service and a fake driver (no machine, no Chromium).
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as realDriver from "@/lib/browserDriver";
import { __resetSettingsForTests, applyPendingSettings, updateSettings } from "@/settings";
import { BrowserError } from "@/lib/browserSessions";
import { setBrowserServiceForTests, type BrowserService } from "@/lib/browserService";

let closedBrowsers = 0; let stopped: string[]; let started: string[]; let gate: Promise<void>; let openPageFails = true;
const listed: string[] = [];
const fakeService = {
  start: async (input: { id: string }) => { started.push(input.id); await gate; listed.push(input.id); },
  proxyFor: () => ({ host: "127.0.0.1", port: 1, password: "pw" }),
  get: (id: string) => ({ id, machine: `m-${id}` }),
  list: () => listed.map((id) => ({ id })),
  stop: async (id: string) => { stopped.push(id); const at = listed.indexOf(id); if (at >= 0) listed.splice(at, 1); },
} as unknown as BrowserService;

beforeEach(() => {
  closedBrowsers = 0; stopped = []; started = []; listed.length = 0; openPageFails = true; gate = Promise.resolve();
  mock.module("@/lib/browserDriver", () => ({
    ...realDriver,
    openBrowser: async () => ({ browser: {}, cdpUrl: "ws://127.0.0.1:1/x", close: async () => { closedBrowsers += 1; } }),
    openPage: async () => { if (openPageFails) throw new Error("the page did not open"); return {}; },
  }));
  setBrowserServiceForTests(fakeService);
  updateSettings({ "stack.browser.enabled": true, "stack.browser.max_sessions": 1 });
  applyPendingSettings();
});
afterEach(() => { mock.module("@/lib/browserDriver", () => realDriver); setBrowserServiceForTests(undefined); __resetSettingsForTests(); });

test("a start that fails after Chromium opened closes that Chromium and stops the machine", async () => {
  const { createBrowserSession } = await import("@/lib/browserHub");
  await expect(createBrowserSession({ id: "hub-leak-1", driver: "agent" } as never)).rejects.toThrow("the page did not open");
  expect(closedBrowsers).toBe(1);
  expect(stopped).toEqual(["hub-leak-1"]);
});

test("two starts at once with a limit of one: the second is refused with 409", async () => {
  const { createBrowserSession } = await import("@/lib/browserHub");
  let release: () => void = () => undefined;
  gate = new Promise<void>((resolve) => { release = resolve; });
  const first = createBrowserSession({ id: "hub-race-1", driver: "agent" } as never);
  const firstSettled = first.catch(() => undefined);
  const second = await createBrowserSession({ id: "hub-race-2", driver: "agent" } as never).then(() => null, (error: unknown) => error);
  expect(second).toBeInstanceOf(BrowserError);
  expect((second as BrowserError).status).toBe(409);
  expect(started).toEqual(["hub-race-1"]);
  release(); await firstSettled;
});
