// The hub's start path over a fake browser service and a fake driver (no machine, no Chromium).
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import * as realDriver from "@/lib/browserDriver";
import { __resetSettingsForTests, applyPendingSettings, updateSettings } from "@/settings";
import { BrowserError } from "@/lib/browserSessions";
import * as realPlaywright from "@/lib/browserPlaywright";
import * as realWiring from "@/lib/browserWiring";
import { setBrowserServiceForTests, type BrowserService } from "@/lib/browserService";
const playwrightSnap = { ...realPlaywright }, wiringSnap = { ...realWiring };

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
    openPage: async () => { if (openPageFails) throw new Error("the page did not open"); return { on: () => undefined, once: () => undefined, off: () => undefined, mainFrame: () => ({}), browser: () => ({ on: () => undefined }), url: () => "about:blank", isClosed: () => false, close: async () => undefined, setDefaultNavigationTimeout: () => undefined }; },
  }));
  setBrowserServiceForTests(fakeService);
  updateSettings({ "stack.browser.enabled": true, "stack.browser.max_sessions": 1 });
  applyPendingSettings();
});
afterEach(() => { mock.module("@/lib/browserDriver", () => realDriver); mock.module("@/lib/browserPlaywright", () => playwrightSnap); mock.module("@/lib/browserWiring", () => wiringSnap); setBrowserServiceForTests(undefined); __resetSettingsForTests(); });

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

test("close continues when pw close rejects", async () => {
  const { createBrowserSession, closeBrowserSession } = await import("@/lib/browserHub");
  openPageFails = false;
  mock.module("@/lib/browserPlaywright", () => ({ ...realPlaywright, attachPlaywright: async () => ({ close: async () => { throw new Error("pw close failed"); } }) }));
  mock.module("@/lib/browserWiring", () => ({ ...realWiring, wireDownloads: async () => null }));
  await createBrowserSession({ id: "hub-pwclose-1", driver: "agent" } as never);
  await closeBrowserSession("hub-pwclose-1");
  expect(closedBrowsers).toBe(1);
  expect(stopped).toContain("hub-pwclose-1");
});

test("viewer leave removes capture entry", async () => {
  const realCapture = { ...(await import("@/lib/browserCapture")) };
  class Quiet extends realCapture.BrowserCapture { override start(): void {} }
  mock.module("@/lib/browserCapture", () => ({ ...realCapture, BrowserCapture: Quiet }));
  try {
    const { pageAdapter, captureViewersForTests } = await import("@/lib/browserHub");
    const page = { on: () => undefined, once: () => undefined, off: () => undefined, mainFrame: () => ({}), url: () => "about:blank", browser: () => ({ on: () => undefined }) } as never;
    const adapter = pageAdapter(page, "m-cap", "hub-cap-1");
    const events = { send: () => undefined, gone: () => undefined } as never;
    const first = adapter.startCapture!(events), second = adapter.startCapture!(events);
    expect(captureViewersForTests("hub-cap-1")).toBe(2);
    await first.stop(); await second.stop();
    expect(captureViewersForTests("hub-cap-1")).toBe(0);
  } finally { mock.module("@/lib/browserCapture", () => realCapture); }
});
