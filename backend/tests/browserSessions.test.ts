// BROWSER-03c: the agent-facing rules of a hosted browser session, against a stand-in page.
import { describe, expect, test } from "bun:test";
import { BrowserError, BrowserSessions, MIN_GOTO_GAP_MS, type PageLike } from "@/lib/browserSessions";
import { eventsAfter, __resetEventsForTests } from "@/lib/events";

function fakePage(overrides: Partial<PageLike> & { status?: number } = {}): PageLike & { calls: string[] } {
  const calls: string[] = [];
  let address = "about:blank";
  return {
    calls,
    async goto(url) { calls.push(`goto ${url}`); address = url; return { status: overrides.status ?? 200, url }; },
    url: () => address,
    async title() { return "Example"; },
    async snapshotText() { return '- generic [ref=e1]:\n  - button "Go" [ref=e7]\n  - textbox "Name" [ref=e8]'; },
    async innerText() { return "Hello"; },
    async screenshotPng() { return new Uint8Array([1, 2, 3]); },
    async click(n) { calls.push(`click ${n}`); },
    async type(n, t, submit) { calls.push(`type ${n} ${t} ${submit}`); },
    async select(n, v) { calls.push(`select ${n} ${v}`); },
    async press(k) { calls.push(`press ${k}`); },
    async scroll(dy) { calls.push(`scroll ${dy}`); },
    async close() { calls.push("close"); },
  async pointer() {}, async key() {},
    ...overrides,
  };
}

const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return "none"; } catch (e) { return e instanceof BrowserError ? e.code : "other"; } };

describe("browser sessions", () => {
  test("CAPTCHA after goto hands off once, and resume clears only its resting host when gone", async () => {
    __resetEventsForTests();
    let challenge = true;
    const page = fakePage({ innerText: async () => challenge ? "Verify you are human" : "Welcome" });
    const s = new BrowserSessions(() => 5000, async () => undefined); s.add("captcha-one", page, { keyName: "example-agent" });
    expect(await code(s.goto("captcha-one", "https://example.com/"))).toBe("captcha_needs_person");
    expect(s.view("captcha-one")).toMatchObject({ state: "waiting_for_you", reason: "This site wants you to prove you are a person", resting_hosts: ["example.com"] });
    expect(eventsAfter(0).filter((event) => event.id as string === "browser.needs_person")).toHaveLength(1);
    expect(await code(s.act("captcha-one", { action: "press", key: "a" }))).toBe("person_in_control");
    expect(eventsAfter(0).filter((event) => event.id as string === "browser.needs_person")).toHaveLength(1);
    challenge = false;
    expect((await s.resume("captcha-one")).controller).toBe("agent");
    expect(s.view("captcha-one").resting_hosts).toEqual([]);
    expect(eventsAfter(0).filter((event) => event.id as string === "browser.needs_person").map((event) => event.data.needed)).toEqual([true, false]);
  });
  test("resume keeps a challenge resting", async () => {
    let challenge = true;
    const p = fakePage({ innerText: async () => challenge ? "Just a moment" : "Fine" });
    const s = new BrowserSessions(() => 5000, async () => undefined); s.add("captcha-two", p);
    expect(await code(s.goto("captcha-two", "https://example.com/"))).toBe("captcha_needs_person");
    await s.resume("captcha-two");
    expect(s.view("captcha-two").resting_hosts).toEqual(["example.com"]);
  });
  test("resume never clears a host resting because of 429", async () => {
    const s = new BrowserSessions(() => 5000, async () => undefined); s.add("captcha-three", fakePage({ status: 429 }));
    expect((await s.goto("captcha-three", "https://example.com/")).status).toBe(429);
    s.handoff("captcha-three", "Please review"); await s.resume("captcha-three");
    expect(s.view("captcha-three").resting_hosts).toEqual(["example.com"]);
  });
  test("detects challenges after successful click and type", async () => {
    for (const action of ["click", "type"] as const) {
      let challenge = false;
      const p = fakePage({ innerText: async () => challenge ? "Verify you are human" : "Example", async click(n) { challenge = true; }, async type(n, t, submit) { challenge = true; } });
      const s = new BrowserSessions(); s.add(`captcha-${action}`, p); await s.snapshot(`captcha-${action}`);
      expect(await code(s.act(`captcha-${action}`, { action, ref: "e7", text: "x" }))).toBe("captcha_needs_person");
    }
  });
  test("goto refuses anything but http and https", async () => {
    const s = new BrowserSessions(); s.add("a", fakePage());
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "chrome://settings", "not a url"]) expect(await code(s.goto("a", bad))).toBe("bad_address");
  });

  test("snapshot returns page text only inside untrusted_content, and act needs a ref from it", async () => {
    const page = fakePage(); const s = new BrowserSessions(); s.add("a", page);
    expect(await code(s.act("a", { action: "click", ref: "e7" }))).toBe("stale_ref");
    const snap = await s.snapshot("a");
    expect(Object.keys(snap)).toEqual(["snapshot_id", "address", "truncated", "untrusted_content"]);
    expect(snap.untrusted_content.tree).toContain("[ref=e7]");
    expect(await s.act("a", { action: "click", ref: "e7" })).toEqual({ done: true });
    expect(page.calls).toContain("click e7");
    expect(await code(s.act("a", { action: "click", ref: "e99" }))).toBe("stale_ref");
  });

  test("a 429 marks the site resting and the next goto there is refused", async () => {
    const s = new BrowserSessions(() => 0, async () => undefined); s.add("a", fakePage({ status: 429 }));
    await s.goto("a", "https://example.com/x");
    expect(s.view("a").resting_hosts).toEqual(["example.com"]);
    expect(await code(s.goto("a", "https://www.example.com/y"))).toBe("host_resting");
  });

  test("goto calls to one site are spaced", async () => {
    let t = 1000; const slept: number[] = [];
    const s = new BrowserSessions(() => t, async (ms) => { slept.push(ms); t += ms; }); s.add("a", fakePage());
    await s.goto("a", "https://example.com/1"); await s.goto("a", "https://example.com/2");
    expect(slept).toEqual([MIN_GOTO_GAP_MS]);
  });

  test("while a person holds control the agent is refused, and resume clears the refs", async () => {
    const s = new BrowserSessions(); s.add("a", fakePage());
    await s.snapshot("a");
    expect(s.handoff("a", "sign in").state).toBe("waiting_for_you");
    for (const call of [s.snapshot("a"), s.extract("a"), s.screenshot("a"), s.act("a", { action: "press", key: "a" }), s.goto("a", "https://example.com")]) expect(await code(call)).toBe("person_in_control");
    s.resume("a");
    expect(await code(s.act("a", { action: "click", ref: "e7" }))).toBe("stale_ref");
  });

  test("confirm all-actions holds an action until a person approves it, and refuse drops it", async () => {
    const page = fakePage(); const s = new BrowserSessions(); s.add("a", page, { confirm: "all-actions" });
    await s.snapshot("a");
    expect(await s.act("a", { action: "click", ref: "e7" })).toEqual({ needs_approval: true });
    expect(s.view("a").held).toEqual({ action: "click", ref: "e7" });
    expect(page.calls).not.toContain("click e7");
    await s.approve("a");
    expect(page.calls).toContain("click e7");
    await s.act("a", { action: "click", ref: "e7" }); s.refuse("a");
    expect(page.calls.filter((c) => c === "click e7")).toHaveLength(1);
  });

  test("close removes the session and later calls say it ended", async () => {
    const page = fakePage(); const s = new BrowserSessions(); s.add("a", page);
    await s.close("a");
    expect(page.calls).toContain("close");
    expect(await code(s.snapshot("a"))).toBe("not_found");
  });
});

describe("browser memory admission", () => {
  const GB = 1024 ** 3;
  test("refuses with no_room when the machine's whole limit plus the reserve is not free, and says what to do", async () => {
    const { browserAdmission } = await import("@/lib/browserHub");
    const refused = browserAdmission(2, { available_bytes: 2 * GB }, GB);
    expect(refused?.code).toBe("no_room");
    expect(refused?.status).toBe(503);
    expect(refused?.message).toContain("needs 2 GB");
    expect(browserAdmission(2, { available_bytes: 3 * GB }, GB)).toBeNull();
    expect(browserAdmission(2, null, GB)).toBeNull();
  });

  test("the view says which connection the session was started on", () => {
    const s = new BrowserSessions();
    s.add("a", fakePage(), { egress: "vpn-3" });
    s.add("b", fakePage());
    expect(s.view("a").egress).toBe("vpn-3");
    expect(s.view("b").egress).toBeNull();
  });
});

test("an element with no box is reported as a 409 in words, and other errors pass through", async () => {
  const { hiddenElementError, BrowserError } = await import("@/lib/browserSessions");
  const hidden = hiddenElementError(new Error("Could not compute box model."));
  expect(hidden).toBeInstanceOf(BrowserError);
  expect((hidden as InstanceType<typeof BrowserError>).status).toBe(409);
  expect((hidden as Error).message).toContain("not available");
  expect(hiddenElementError(new Error("locator.click: Timeout 8000ms exceeded.\nCall log: waiting for element to be visible"))).toBeInstanceOf(BrowserError);
  const other = new Error("the pipe closed");
  expect(hiddenElementError(other)).toBe(other);
});

test("a timeout is not reported as a hidden element", async () => {
  const { hiddenElementError, BrowserError } = await import("@/lib/browserSessions");
  const slow = hiddenElementError(new Error("locator.click: Timeout 8000ms exceeded.")) as InstanceType<typeof BrowserError>;
  expect(slow).toBeInstanceOf(BrowserError);
  expect(slow.status).toBe(409);
  expect(slow.message).toContain("slow");
  expect(slow.message).not.toContain("hidden");
});
