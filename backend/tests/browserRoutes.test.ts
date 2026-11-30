// BROWSER-03d: the browser session routes, with a stand-in page (no machine). Real-browser run: browserReal.test.ts (opt-in).
import { afterEach, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { browserSessions } from "@/lib/browserHub";
import type { PageLike } from "@/lib/browserSessions";
import { __resetSettingsForTests, applyPendingSettings, updateSettings } from "@/settings";

const page = (): PageLike => ({
  async goto(url) { return { status: 200, url }; }, url: () => "https://example.com/", async title() { return "Example"; },
  async axTree() { return { role: "RootWebArea", name: "Example", children: [{ role: "button", name: "Go", backendNodeId: 7 }] }; },
  async innerText() { return "Hello"; }, async screenshotPng() { return new Uint8Array([137, 80, 78, 71]); },
  async click() {}, async type() {}, async select() {}, async press() {}, async scroll() {}, async close() {},
  async pointer() {}, async key() {},
});
const call = (path: string, init?: RequestInit) => app.request(`/stack/v1/browser/sessions${path}`, init);
const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

afterEach(async () => { await browserSessions.close("route-test"); __resetSettingsForTests(); });

describe("browser session routes", () => {
  test("starting a session while the switch is off says how to turn it on", async () => {
    updateSettings({ "stack.browser.enabled": false });
    applyPendingSettings();
    const response = await post("", { id: "route-off-1", driver: "agent" });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { error: string }).error).toContain("switched off");
  });

  test("an unknown session is 404 in plain words", async () => {
    const response = await call("/nope-nope");
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error: string }).error).toContain("No browser session");
  });

  test("goto refuses a file address, snapshot keeps page text in untrusted_content, act needs a fresh ref", async () => {
    browserSessions.add("route-test", page());
    const bad = await post("/route-test/goto", { address: "file:///etc/passwd" });
    expect(bad.status).toBe(422);
    const snap = (await (await call("/route-test/snapshot")).json()) as { untrusted_content: { tree: string }; snapshot_id: number };
    expect(snap.untrusted_content.tree).toContain("[ref=e7]");
    expect((await post("/route-test/act", { action: "click", ref: "e99" })).status).toBe(409);
    expect((await post("/route-test/act", { action: "click", ref: "e7" })).status).toBe(200);
    const shot = await call("/route-test/screenshot");
    expect(shot.headers.get("content-type")).toBe("image/png");
  });

  test("handoff locks the agent out until resume", async () => {
    browserSessions.add("route-test", page());
    expect((await post("/route-test/handoff", { reason: "sign in" })).status).toBe(200);
    expect((await call("/route-test/snapshot")).status).toBe(409);
    expect((await post("/route-test/resume", {})).status).toBe(200);
    expect((await call("/route-test/snapshot")).status).toBe(200);
  });
});

describe("address suggestions before a session exists", () => {
  test("GET /suggest answers common sites with no session, so the bar helps on a blank new tab", async () => {
    const res = await call(`/suggest?q=${encodeURIComponent("you")}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { suggestions: Array<{ address: string; kind: string }> };
    expect(body.suggestions[0]).toMatchObject({ address: "https://www.youtube.com/", kind: "site" });
    expect(body.suggestions.every((r) => r.kind === "site")).toBe(true);
    expect(((await (await call("/suggest?q=")).json()) as { suggestions: unknown[] }).suggestions).toEqual([]);
  });
});

describe("address suggestions before any session is open", () => {
  test("with no profile named it offers common sites; naming a saved profile adds the pages that profile visited", async () => {
    const { recordVisit, clearHistory } = await import("@/lib/browserHistory");
    recordVisit("profile:clip-suggest", "https://recipes.example.com/soup?token=abc", "Soup recipes");
    try {
      const plain = (await (await call("/suggest?q=you")).json()) as { suggestions: Array<{ address: string; kind: string }> };
      expect(plain.suggestions[0]).toMatchObject({ address: "https://www.youtube.com/", kind: "site" });
      const without = (await (await call("/suggest?q=recipes")).json()) as { suggestions: unknown[] };
      expect(without.suggestions).toEqual([]);
      const withProfile = (await (await call("/suggest?q=recipes&profile=clip-suggest")).json()) as { suggestions: Array<{ address: string; title?: string; kind: string }> };
      expect(withProfile.suggestions).toEqual([{ address: "https://recipes.example.com/soup", title: "Soup recipes", kind: "visited" }]);
    } finally { clearHistory("profile:clip-suggest"); }
  });
});
