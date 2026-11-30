// BROWSER-24, opt-in (STACK_REAL_BROWSER=1): key to picture on a real browser machine. A page flips the whole screen black/white on each key; the
// test sends a key through the same call the viewer socket makes (page.key), and times how long until the picture that carries the flip arrives at
// the Stack (the next frame far bigger than its neighbours). That covers the CDP dispatch, Chromium paint, the capture, the encode and the exec pipe;
// what is left of the path (the socket to the page, decode, the page's playout delay) is measured in the page. Also sends Ctrl+A in a text box
// and reads the selection back, so the modifier path is shown to reach Chromium.
//   STACK_KEY_ROUNDS=40  STACK_KEY_SOUND=1 (sound on while measuring)
import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { updateSettings } from "@/settings";
import { browserSessions } from "@/lib/browserHub";
import { browserMachineName } from "@/lib/browserMachine";
import { VIDEO_MARKER } from "@/lib/browserCapture";

const real = process.env.STACK_REAL_BROWSER === "1";
const post = (path: string, body: unknown) => app.request(`/stack/v1/browser/sessions${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const CONTAINER = process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";
const exec = (machine: string, script: string): string => Bun.spawnSync([CONTAINER, "exec", machine, "sh", "-c", script], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
const pct = (xs: number[], q: number): number => { if (xs.length === 0) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * q))]!; };

describe.skipIf(!real)("key to picture on a real machine", () => {
  test("a key press reaches Chromium and its picture reaches the Stack; Ctrl+A selects all", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const id = "real-key-1";
    expect((await post("", { id, driver: "person" })).status).toBe(201);
    const machine = browserMachineName(id);
    try {
      exec(machine, "mkdir -p /tmp/clip && chmod 755 /tmp/clip");
      exec(machine, `printf '%s' '<body style="margin:0;background:#000"><div id=p style="width:160px;height:160px;background:#000"></div><script>let on=false;document.addEventListener("keydown",()=>{on=!on;p.style.background=on?"#fff":"#000"});document.body.tabIndex=0;document.body.focus();</script></body>' > /tmp/clip/keyflash.html`);
      exec(machine, `printf '%s' '<body><input id=t value="hello world" style="font-size:40px"><script>t.focus()</script></body>' > /tmp/clip/box.html; chmod 644 /tmp/clip/box.html`);
      const page = browserSessions.viewer(id).page;
      await page.resize?.(1200, 800);

      // Modifiers: Ctrl+A in the text box selects everything.
      await page.goto("file:///tmp/clip/box.html");
      await Bun.sleep(1500);
      await page.key({ type: "down", key: "a", mods: 2 }); await page.key({ type: "up", key: "a", mods: 2 });
      await Bun.sleep(200);
      const selected = (await page.selectedText?.(false))?.text;
      console.log(`SELECTED ${JSON.stringify(selected)}`);

      await page.goto("file:///tmp/clip/keyflash.html");
      await Bun.sleep(1500);
      const frames: Array<{ arrived: number; size: number; at: number }> = [];
      const handle = page.startCapture!({ send: (f: Uint8Array) => { if (f[0] === VIDEO_MARKER) frames.push({ arrived: performance.now(), size: f.length, at: new DataView(f.buffer, f.byteOffset).getFloat64(6) }); }, gone: () => undefined, state: () => undefined } as never);
      handle.resize(1200, 800);
      if (process.env.STACK_KEY_SOUND === "1") handle.setSound(true);
      await Bun.sleep(3000);
      const rounds = Number(process.env.STACK_KEY_ROUNDS ?? 40);
      const grabbed: number[] = []; const sent: number[] = []; const dispatch: number[] = []; const toPicture: number[] = [];
      for (let i = 0; i < rounds; i++) {
        await Bun.sleep(400 + ((i * 37) % 170));
        const before = frames.length;
        const t0 = performance.now();
        await page.key({ type: "down", key: "x" }); await page.key({ type: "up", key: "x" });
        const t1 = performance.now();
        const recent = frames.slice(Math.max(0, before - 10), before).map((f) => f.size).sort((a, b) => a - b);
        const typical = recent[Math.floor(recent.length / 2)] ?? 1000;
        let hit: number | undefined; let hitFrame: (typeof frames)[number] | undefined;
        for (let w = 0; w < 100 && hit === undefined; w++) { await Bun.sleep(10); const f = frames.slice(before).find((x) => x.size > Math.max(Number(process.env.STACK_KEY_MIN ?? 300), typical * 3) && x.size < 50_000); if (f) { hit = f.arrived; hitFrame = f; } }
        if (hit !== undefined) { dispatch.push(t1 - t0); toPicture.push(hit - t0); grabbed.push(hitFrame!.at); sent.push(t0); }
      }
      await handle.stop();
      const base = Math.min(...frames.map((f) => f.arrived - f.at));
      const late = frames.map((f) => f.arrived - f.at - base);
      const sizes = frames.map((f) => f.size);
      console.log(`SIZES p50=${pct(sizes, 0.5)} p90=${pct(sizes, 0.9)} p99=${pct(sizes, 0.99)}`);
      const out = { frameLateP50: Math.round(pct(late, 0.5)), frameLateP95: Math.round(pct(late, 0.95)), frameLateMax: Math.round(Math.max(...late)), rounds, found: toPicture.length, dispatchP50: Math.round(pct(dispatch, 0.5)), dispatchP95: Math.round(pct(dispatch, 0.95)), keyToStackPictureP50: Math.round(pct(toPicture, 0.5)), keyToStackPictureP95: Math.round(pct(toPicture, 0.95)), keyToStackPictureMax: Math.round(Math.max(...toPicture)) };
      console.log(`KEYLATENCY ${JSON.stringify(out)}`);
      expect(toPicture.length).toBeGreaterThan(rounds / 2);
      expect(selected).toBe("hello world");
    } finally { await app.request(`/stack/v1/browser/sessions/${id}`, { method: "DELETE" }); }
  }, 180_000);
});
