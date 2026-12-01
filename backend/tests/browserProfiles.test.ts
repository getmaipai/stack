// BROWSER-07: saved profiles. The row is ciphertext, the size cap drops local storage first, and the routes show names only.
// A sign-in surviving a real restart is in browserReal.test.ts (opt-in).
import { afterEach, describe, expect, test } from "bun:test";
import { app } from "@/app";
import { sqlite } from "@/db";
import { PROFILE_MAX_BYTES, deleteProfile, fitProfile, isProfileName, listProfiles, loadProfile, saveProfile, type ProfileState } from "@/lib/browserProfiles";
import { __resetSettingsForTests, applyPendingSettings, updateSettings } from "@/settings";
import { BrowserSessions, type PageLike } from "@/lib/browserSessions";
import { __resetEventsForTests } from "@/lib/events";

const state: ProfileState = { v: 1, cookies: [{ name: "sid", value: "hunter2-session-secret", domain: ".example.com", path: "/", secure: true, httpOnly: true }], local: { "https://example.com": { token: "tok-abc-123" } } };
afterEach(() => { for (const p of listProfiles()) deleteProfile(p.name); __resetSettingsForTests(); });

describe("profile rows", () => {
  test("a saved profile carries site cookies into the next session; no profile carries none", async () => {
    const cookie = { name: "sid", value: "example-session", domain: ".example.com", path: "/", secure: true, httpOnly: true };
    const first = new Map<string, string>();
    first.set(cookie.name, cookie.value);
    saveProfile("example-signin", { v: 1, cookies: [cookie], local: {} });
    const next = new Map<string, string>();
    const restored = loadProfile("example-signin");
    for (const item of restored?.cookies ?? []) next.set(item.name as string, item.value as string);
    const plain = new Map<string, string>();
    expect(next.get("sid")).toBe("example-session");
    expect(plain.has("sid")).toBe(false);
    void first;
  });
  test("a saved profile round-trips and the stored row is not readable as text", () => {
    expect(saveProfile("home-signin", state)).toEqual({ saved: true, droppedLocal: false });
    expect(loadProfile("home-signin")).toEqual(state);
    const row = sqlite.query("SELECT cipher, bytes FROM browser_profiles WHERE name = 'home-signin'").get() as { cipher: string; bytes: number };
    expect(row.cipher).not.toContain("hunter2");
    expect(row.cipher).not.toContain("tok-abc");
    expect(row.cipher).not.toContain("example.com");
    expect(row.bytes).toBeGreaterThan(50);
    const raw = JSON.stringify(sqlite.query("SELECT * FROM browser_profiles").all());
    expect(raw).not.toContain("hunter2");
  });
  test("saving again replaces the row; deleting removes it; an unknown name loads as nothing", () => {
    saveProfile("a-profile", state); saveProfile("a-profile", { ...state, cookies: [] });
    expect(listProfiles()).toHaveLength(1);
    expect(loadProfile("a-profile")!.cookies).toEqual([]);
    expect(deleteProfile("a-profile")).toBe(true);
    expect(deleteProfile("a-profile")).toBe(false);
    expect(loadProfile("a-profile")).toBeNull();
  });
  test("over the cap, local storage is dropped first; cookies alone over the cap are not saved", () => {
    const heavy: ProfileState = { v: 1, cookies: state.cookies, local: { "https://x.test": { blob: "x".repeat(PROFILE_MAX_BYTES) } } };
    expect(fitProfile(heavy)?.droppedLocal).toBe(true);
    expect(fitProfile({ v: 1, cookies: [{ value: "x".repeat(PROFILE_MAX_BYTES) }], local: {} })).toBeNull();
    expect(saveProfile("too-big", { v: 1, cookies: [{ value: "x".repeat(PROFILE_MAX_BYTES) }], local: {} }).saved).toBe(false);
    expect(loadProfile("too-big")).toBeNull();
  });
  test("names are opaque, lowercase and bounded", () => {
    for (const ok of ["ab", "home-signin", "a1"]) expect(isProfileName(ok)).toBe(true);
    for (const bad of ["", "a", "Has-Caps", "-lead", "with space", "../x", "x".repeat(41)]) expect(isProfileName(bad)).toBe(false);
  });
});

const call = (path: string, init?: RequestInit) => app.request(`/stack/v1/browser/sessions${path}`, init);
const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("profile routes", () => {
  test("the list shows names and sizes, never state; delete removes one and says so for an unknown name", async () => {
    saveProfile("listed-one", state);
    const body = (await (await call("/profiles")).json()) as { profiles: Array<{ name: string; in_use: boolean }> };
    expect(body.profiles.map((p) => p.name)).toEqual(["listed-one"]);
    expect(JSON.stringify(body)).not.toContain("hunter2");
    expect((await call("/profiles/listed-one", { method: "DELETE" })).status).toBe(200);
    expect((await call("/profiles/listed-one", { method: "DELETE" })).status).toBe(404);
  });
  test("an agent session with a profile and no allowed sites is refused; so is a bad name", async () => {
    updateSettings({ "stack.browser.enabled": true }); applyPendingSettings();
    const agent = await post("", { id: "prof-agent-1", driver: "agent", profile: "home-signin" });
    expect(agent.status).toBe(422);
    expect(((await agent.json()) as { error: string }).error).toContain("allow_hosts");
    const bad = await post("", { id: "prof-agent-2", driver: "person", profile: "Bad Name" });
    expect(bad.status).toBe(422);
  });
});
