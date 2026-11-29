// BROWSER-03: the real thing, opt-in (STACK_REAL_BROWSER=1). Needs Apple's container tool, the maipai-browser:local image and the
// internet. Starts one machine, opens example.com through the relay, reads it, and checks a denied site and a private address.
import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { updateSettings } from "@/settings";
import { browserSessions } from "@/lib/browserHub";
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
      expect(snap.untrusted_content.tree).toContain("Example Domain");
      // The viewer's picture: the screencast hands over a JPEG of the page.
      const frame = await new Promise<Uint8Array>(async (resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no screencast frame in 10 s")), 10_000);
        const stop = await browserSessions.viewer("real-browser-1").page.startScreencast((jpeg) => { clearTimeout(timer); void stop().then(() => resolve(jpeg)); });
      });
      expect([frame[0], frame[1]]).toEqual([0xff, 0xd8]);
      expect(frame.length).toBeGreaterThan(1000);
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
});
