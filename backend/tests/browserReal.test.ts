// BROWSER-03: the real thing, opt-in (STACK_REAL_BROWSER=1). Needs Apple's container tool, the maipai-browser:local image and the
// internet. Starts one machine, opens example.com through the relay, reads it, and checks a denied site and a private address.
import { describe, expect, test } from "bun:test";
import { VIDEO_HEADER_BYTES, VIDEO_MARKER, isVideoFrame } from "@/lib/browserCapture";
import { app } from "@/app";
import { updateSettings } from "@/settings";
import { browserSessions, openedBrowserForTests } from "@/lib/browserHub";
import { sqlite } from "@/db";
import { relayStats } from "@/egress/relay";

const real = process.env.STACK_REAL_BROWSER === "1";
const call = (path: string, init?: RequestInit) => app.request(`/stack/v1/browser/sessions${path}`, init);
const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe.skipIf(!real)("hosted browser, real machine", () => {
  test("loads a public page through the relay, refuses a denied site, and closes cleanly", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const created = await post("", { id: "real-browser-1", driver: "agent", deny_hosts: ["iana.org"] });
    expect(created.status).toBe(201);
    try {
      // A session sitting on a blank page carries nothing: Chromium still knocks for a few Google services (sign-in, push) without the
      // session's token, and each knock is answered 407 and dropped. No request may succeed.
      const carried = () => relayStats().requests - relayStats().failures;
      const before = carried();
      await Bun.sleep(Number(process.env.STACK_REAL_BROWSER_QUIET_MS ?? 20_000));
      expect(carried()).toBe(before);
      const went = await post("/real-browser-1/goto", { address: "https://example.com/" });
      expect(went.status).toBe(200);
      const snap = (await (await call("/real-browser-1/snapshot")).json()) as { untrusted_content: { tree: string } };
      expect(snap.untrusted_content.tree).toContain("documentation examples");
      // The viewer's picture: the real-screen capture hands over a video unit of the page.
      const frame = await new Promise<Uint8Array>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no video unit in 15 s")), 15_000);
        const capture = browserSessions.viewer("real-browser-1").page.startCapture!({
          send: (unit) => { if (isVideoFrame(unit)) { clearTimeout(timer); void capture.stop().then(() => resolve(unit)); } },
          soundUnavailable: () => undefined, gone: (why) => reject(new Error(why)),
        });
      });
      expect(frame[0]).toBe(VIDEO_MARKER);
      expect(frame.length).toBeGreaterThan(VIDEO_HEADER_BYTES + 20);
      const denied = await post("/real-browser-1/goto", { address: "https://www.iana.org/" });
      expect(denied.status).toBe(502);
      const priv = await post("/real-browser-1/goto", { address: "http://192.168.64.1/" });
      // A plain http address is answered by the relay itself (its own 403 sentence is the page); an https one fails the tunnel.
      const refusal = (await priv.json()) as { status?: number };
      expect(priv.status === 502 || refusal.status === 403).toBe(true);
    } finally {
      expect((await call("/real-browser-1", { method: "DELETE" })).status).toBe(200);
    }
  }, 120_000);

  type DownloadsBody = { cap_bytes: number; files: Array<{ id: string; state: string; bytes: number; sha256: string | null; reason: string | null }> };
  const waitFor = async <T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 60_000): Promise<T> => {
    const end = Date.now() + ms; let value = await read();
    while (!done(value) && Date.now() < end) { await Bun.sleep(1000); value = await read(); }
    return value;
  };
  const downloads = async (id: string) => (await (await call(`/${id}/downloads`)).json()) as DownloadsBody;

  test("BROWSER-05: a real download lands in quarantine, the agent cannot read it, a person can copy it out, an oversize file is cut off", async () => {
    updateSettings({ "stack.browser.enabled": true, "stack.browser.download_mb": 1 });
    expect((await post("", { id: "real-dl-1", driver: "agent", downloads: true })).status).toBe(201);
    try {
      await post("/real-dl-1/goto", { address: "https://httpbin.org/response-headers?Content-Type=application/octet-stream&Content-Disposition=attachment;%20filename=t.bin" });
      const small = await waitFor(() => downloads("real-dl-1"), (d) => d.files.some((f) => f.state === "ready"));
      const file = small.files.find((f) => f.state === "ready")!;
      expect(file.bytes).toBeGreaterThan(0);
      expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
      // The agent's turn lists the file but cannot read it.
      const refused = await call(`/real-dl-1/downloads/${file.id}`);
      expect(refused.status).toBe(409);
      // A person copies it out; the bytes match the hash the machine computed.
      expect((await post("/real-dl-1/handoff", { reason: "copy a file" })).status).toBe(200);
      const copied = await call(`/real-dl-1/downloads/${file.id}`);
      expect(copied.status).toBe(200);
      const bytes = new Uint8Array(await copied.arrayBuffer());
      expect(bytes.length).toBe(file.bytes);
      expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(file.sha256!);
      // Over the cap (1 MB): cut off, and the file is not kept.
      await post("/real-dl-1/resume", {});
      await post("/real-dl-1/goto", { address: "https://proof.ovh.net/files/10Mb.dat" });
      const big = await waitFor(() => downloads("real-dl-1"), (d) => d.files.some((f) => f.state === "refused"));
      const cut = big.files.find((f) => f.state === "refused")!;
      expect(cut.reason).toContain("larger than the 1 MB limit");
      expect(cut.sha256).toBeNull();
    } finally {
      expect((await call("/real-dl-1", { method: "DELETE" })).status).toBe(200);
      updateSettings({ "stack.browser.download_mb": 200 });
    }
    // With downloads off (the default), a page's download gets nothing and the session has no quarantine.
    expect((await post("", { id: "real-dl-2", driver: "agent" })).status).toBe(201);
    try { expect((await call("/real-dl-2/downloads")).status).toBe(409); } finally { await call("/real-dl-2", { method: "DELETE" }); }
  }, 240_000);

  test("BROWSER-07: a profile's sign-in survives close and reopen, the row is not text, a second session is refused, delete empties it", async () => {
    updateSettings({ "stack.browser.enabled": true, "stack.browser.max_sessions": 2 });
    const cookies = async (id: string) => {
      const client = await openedBrowserForTests(id)!.target().createCDPSession();
      try { return ((await client.send("Storage.getCookies")) as unknown as { cookies: Array<{ name: string; value: string }> }).cookies; } finally { await client.detach(); }
    };
    expect((await post("", { id: "real-prof-1", driver: "person", profile: "real-signin" })).status).toBe(201);
    try {
      const second = await post("", { id: "real-prof-2", driver: "person", profile: "real-signin" });
      expect(second.status).toBe(409);
      expect(((await second.json()) as { error: string }).error).toContain("Another session has this profile open");
      await post("/real-prof-1/goto", { address: "https://example.com/" });
      const client = await openedBrowserForTests("real-prof-1")!.target().createCDPSession();
      await client.send("Storage.setCookies", { cookies: [{ name: "sid", value: "real-session-secret-77", domain: "example.com", path: "/", secure: true }] });
      await client.detach();
    } finally { expect((await call("/real-prof-1", { method: "DELETE" })).status).toBe(200); }
    const row = sqlite.query("SELECT cipher FROM browser_profiles WHERE name = 'real-signin'").get() as { cipher: string };
    expect(row.cipher).not.toContain("real-session-secret-77");
    expect(row.cipher).not.toContain("example.com");
    // Reopened: the cookie is back with no sign-in typed.
    expect((await post("", { id: "real-prof-3", driver: "person", profile: "real-signin" })).status).toBe(201);
    try { expect((await cookies("real-prof-3")).some((c) => c.name === "sid" && c.value === "real-session-secret-77")).toBe(true); }
    finally { await call("/real-prof-3", { method: "DELETE" }); }
    // Deleted: the next session starts empty.
    expect((await call("/profiles/real-signin", { method: "DELETE" })).status).toBe(200);
    expect((await post("", { id: "real-prof-4", driver: "person", profile: "real-signin" })).status).toBe(201);
    try { expect((await cookies("real-prof-4")).some((c) => c.name === "sid")).toBe(false); } finally { await call("/real-prof-4", { method: "DELETE" }); call("/profiles/real-signin", { method: "DELETE" }); updateSettings({ "stack.browser.max_sessions": 1 }); }
  }, 240_000);
});
