// BROWSER-25: the relay renumbers ids per client and gives events to everyone; the real-Chromium test runs puppeteer and Playwright on one pipe.
import { describe, expect, test } from "bun:test";
import { CdpMux } from "@/lib/cdpMux";
import { localChromium, openLocal, playwrightOn } from "./pwHarness";

describe("CdpMux", () => {
  test("two clients with the same ids each get their own reply; events reach both", () => {
    const sent: string[] = []; const a: string[] = []; const b: string[] = [];
    const mux = new CdpMux((m) => sent.push(m));
    const ca = mux.attach((m) => a.push(m)); const cb = mux.attach((m) => b.push(m));
    ca.send('{"id":1,"method":"A"}'); cb.send('{"id":1,"method":"B"}');
    const ids = sent.map((m) => (JSON.parse(m) as { id: number }).id);
    expect(new Set(ids).size).toBe(2);
    mux.fromBrowser(JSON.stringify({ id: ids[1], result: { who: "b" } }));
    mux.fromBrowser(JSON.stringify({ id: ids[0], result: { who: "a" } }));
    mux.fromBrowser('{"method":"Event","params":{}}');
    expect(a.map((m) => JSON.parse(m))).toEqual([{ id: 1, result: { who: "a" } }, { method: "Event", params: {} }]);
    expect(b.map((m) => JSON.parse(m))).toEqual([{ id: 1, result: { who: "b" } }, { method: "Event", params: {} }]);
  });
});

const exe = localChromium();
describe.skipIf(exe === null)("puppeteer and Playwright on one Chromium pipe", () => {
  test("both drive the same page, and the endpoint takes one connection", async () => {
    const opened = await openLocal(exe!);
    try {
      const page = await opened.browser.newPage();
      await page.setContent("<button id=b>hi</button>");
      const pw = await playwrightOn(opened);
      const second = await fetch(opened.cdpUrl.replace("ws:", "http:"));
      expect(second.status).toBe(404);
      let pwPage = pw.contexts()[0]!.pages()[0]!;
      for (const candidate of pw.contexts()[0]!.pages()) if (await candidate.locator("#b").count() > 0) pwPage = candidate;
      expect(await pwPage.locator("#b").textContent()).toBe("hi");
      await pwPage.locator("#b").click();
      expect(await page.evaluate("document.title")).toBe("");
      await pw.close();
    } finally { await opened.close(); }
  }, 30_000);
});
