// BROWSER-03: the real thing, opt-in (STACK_REAL_BROWSER=1). Needs Apple's container tool, the maipai-browser:local image and the
// internet. Starts one machine, opens example.com through the relay, reads it, and checks a denied site and a private address.
import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { updateSettings } from "@/settings";

const real = process.env.STACK_REAL_BROWSER === "1";
const call = (path: string, init?: RequestInit) => app.request(`/stack/v1/browser/sessions${path}`, init);
const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe.skipIf(!real)("hosted browser, real machine", () => {
  test("loads a public page through the relay, refuses a denied site, and closes cleanly", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const created = await post("", { id: "real-browser-1", driver: "agent", deny_hosts: ["iana.org"] });
    expect(created.status).toBe(201);
    try {
      const went = await post("/real-browser-1/goto", { address: "https://example.com/" });
      expect(went.status).toBe(200);
      const snap = (await (await call("/real-browser-1/snapshot")).json()) as { untrusted_content: { tree: string } };
      expect(snap.untrusted_content.tree).toContain("Example Domain");
      const denied = await post("/real-browser-1/goto", { address: "https://www.iana.org/" });
      expect(denied.status).toBe(502);
      const priv = await post("/real-browser-1/goto", { address: "http://192.168.64.1/" });
      expect(priv.status).toBe(502);
    } finally {
      expect((await call("/real-browser-1", { method: "DELETE" })).status).toBe(200);
    }
  }, 120_000);
});
