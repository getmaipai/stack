// A new tab or popup (a sign-in window, a target=_blank link) opens at the whole screen's size, so its layout is wider than the capture region and the
// viewer sees its right side cut off. The adapter follows the newest tab: the same viewport as the pane, input and keys to it, and back to the opener
// when it closes. Fakes stand in for puppeteer's page.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { pageAdapter } from "@/lib/browserHub";

const world = new EventEmitter();
class FakePage extends EventEmitter {
  browser() { return world; }
  viewports: Array<{ width: number; height: number; deviceScaleFactor?: number }> = [];
  fronted = 0; log: string[] = [];
  constructor(readonly name: string) { super(); }
  async setViewport(v: { width: number; height: number; deviceScaleFactor?: number }) { this.viewports.push(v); }
  async bringToFront() { this.fronted += 1; }
  mainFrame() { return {}; }
  keyboard = { down: async (k: string) => { this.log.push(`down ${k}`); }, up: async (k: string) => { this.log.push(`up ${k}`); }, sendCharacter: async (t: string) => { this.log.push(`char ${t}`); } };
  mouse = { move: async (x: number, y: number) => { this.log.push(`move ${x},${y}`); } };
}
const settle = () => Bun.sleep(5);

describe("the adapter follows the newest tab", () => {
  test("a popup gets the pane's viewport and the person's input; closing it goes back to the opener", async () => {
    const opener = new FakePage("opener"); const popup = new FakePage("popup"); const prepared: string[] = [];
    const adapter = pageAdapter(opener as never, undefined, undefined, async (p) => { prepared.push((p as unknown as FakePage).name); });
    await adapter.resize?.(1375, 798);
    expect(opener.viewports.at(-1)).toMatchObject({ width: 1375, height: 798, deviceScaleFactor: 1.25 });
    world.emit("targetcreated", { type: () => "page", page: async () => popup }); await settle();
    expect(prepared).toEqual(["popup"]);
    expect(popup.viewports.at(-1)).toMatchObject({ width: 1375, height: 798, deviceScaleFactor: 1.25 });
    expect(popup.fronted).toBeGreaterThan(0);
    await adapter.pointer({ type: "move", x: 5, y: 6 });
    await adapter.key({ key: "a", type: "down" } as never).catch(() => undefined);
    expect(popup.log).toContain("move 5,6"); expect(opener.log).not.toContain("move 5,6");
    await adapter.resize?.(900, 600); // a pane resize reaches the tab being shown
    expect(popup.viewports.at(-1)).toMatchObject({ width: 900, height: 600 });
    popup.emit("close"); await settle();
    expect(opener.fronted).toBeGreaterThan(0);
    expect(opener.viewports.at(-1)).toMatchObject({ width: 900, height: 600 }); // the opener is brought up to the size it missed
    await adapter.pointer({ type: "move", x: 7, y: 8 });
    expect(opener.log).toContain("move 7,8");
  });
});

import { captureSize, viewportFor } from "@/lib/browserCapture";
import { parseInput } from "@/routes/browserStream";
import { SCREEN_DENSITY } from "@/lib/browserMachine";

describe("the size message and the capture region agree", () => {
  test("for any pane the picture is the page's viewport times the density, so no crop and no letterbox", () => {
    for (const [w, h] of [[1375, 798], [900, 600], [1600, 1000], [700, 500], [2400, 1500], [320, 240], [1719, 998]] as const) {
      const view = viewportFor(w, h); const shot = captureSize(view.width, view.height);
      expect(Math.abs(shot.width - view.width * SCREEN_DENSITY)).toBeLessThanOrEqual(1);
      expect(Math.abs(shot.height - view.height * SCREEN_DENSITY)).toBeLessThanOrEqual(1);
      expect(view.width).toBeLessThanOrEqual(w); expect(view.height).toBeLessThanOrEqual(h);
    }
  });
  test("a malformed size message is ignored, never half applied", () => {
    expect(parseInput('{"t":"resize","width":"900","height":600}')?.resize).toBeUndefined();
    expect(parseInput('{"t":"resize","width":900}')?.resize).toBeUndefined();
    expect(parseInput('{"t":"resize","width":900,"height":600,"scale":"x"}')?.resize).toEqual({ width: 900, height: 600, scale: 1 });
  });
});
