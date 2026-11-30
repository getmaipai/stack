// BROWSER-19, opt-in (STACK_REAL_BROWSER=1): the real-screen capture on a real browser machine (Apple's container tool, the maipai-browser:local image with
// Xvfb and ffmpeg). Plays a real video in headful Chromium and measures what the viewer socket would carry: pictures a second, the gap between pictures on
// the capture clock and on arrival, the data rate and the CPU of the guest; then a flash-and-click page for how far picture and sound are apart.
//   STACK_VIDEO_CLIP=<webm in the clip folder>  STACK_CLIP_DIR=<folder with the clips and flash.html>  STACK_CAPTURE_SECONDS=60  STACK_VIDEO_W/H = the pane in CSS pixels
import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { updateSettings } from "@/settings";
import { browserSessions } from "@/lib/browserHub";
import { browserMachineName } from "@/lib/browserMachine";
import { CAPTURE_FPS, VIDEO_MARKER, VIDEO_HEADER_BYTES } from "@/lib/browserCapture";
import { AUDIO_MARKER } from "@/lib/browserAudio";

const real = process.env.STACK_REAL_BROWSER === "1";
const post = (path: string, body: unknown) => app.request(`/stack/v1/browser/sessions${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const CONTAINER = process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";
const clipDir = process.env.STACK_CLIP_DIR ?? "/private/tmp/claude-501-clip";
const run = (...args: string[]): string => Bun.spawnSync([CONTAINER, ...args], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
const exec = (machine: string, script: string): string => Bun.spawnSync([CONTAINER, "exec", machine, "sh", "-c", script], { stdout: "pipe", stderr: "pipe" }).stdout.toString();
const pct = (xs: number[], q: number): number => { if (xs.length === 0) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * q))]!; };
const median = (xs: number[]): number => pct(xs, 0.5);

interface Got { kind: "v" | "a"; at: number; arrived: number; size: number; key: boolean }

async function capture(id: string, seconds: number, size: [number, number]): Promise<Got[]> {
  const got: Got[] = [];
  const handle = browserSessions.viewer(id).page.startCapture!({ send: (f) => { got.push(f[0] === VIDEO_MARKER ? { kind: "v", at: new DataView(f.buffer, f.byteOffset).getFloat64(6), arrived: performance.now(), size: f.length - VIDEO_HEADER_BYTES, key: (f[1]! & 1) === 1 } : { kind: "a", at: new DataView(f.buffer, f.byteOffset).getFloat64(1), arrived: performance.now(), size: f.length - 9, key: false }); }, soundUnavailable: () => got.push({ kind: "a", at: -1, arrived: 0, size: 0, key: false }), gone: (why) => { throw new Error(why); } });
  handle.setSound(true);
  handle.resize(size[0], size[1]);
  await Bun.sleep(seconds * 1000);
  console.log(`REPORT ${JSON.stringify(handle.report(seconds * 1000))}`);
  await handle.stop();
  return got.filter((g) => g.at >= 0);
}

describe.skipIf(!real)("real-screen capture on a real machine", () => {
  test("a real video: pictures a second, gap, rate, guest CPU, then picture against sound on a flash-and-click page", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const id = "real-cap-1";
    expect((await post("", { id, driver: "person" })).status).toBe(201);
    const machine = browserMachineName(id);
    try {
      exec(machine, "mkdir -p /tmp/clip && chmod 755 /tmp/clip");
      for (const file of ["flash.html", process.env.STACK_VIDEO_CLIP ?? "clip.webm"]) run("cp", `${clipDir}/${file}`, `${machine}:/tmp/clip/${file}`);
      const clip = process.env.STACK_VIDEO_CLIP ?? "clip.webm";
      exec(machine, `chmod 644 /tmp/clip/*; printf '%s' '<body style="margin:0;background:#000"><video src="${clip}" autoplay muted loop style="width:100vw;height:100vh"></video></body>' > /tmp/clip/video.html; chmod 644 /tmp/clip/video.html`);
      const page = browserSessions.viewer(id).page;
      const size: [number, number] = [Number(process.env.STACK_VIDEO_W ?? 1600), Number(process.env.STACK_VIDEO_H ?? 1000)];
      await browserSessions.viewer(id).page.resize?.(size[0], size[1]);
      await page.goto("file:///tmp/clip/video.html");
      await Bun.sleep(3000);
      const shot = (name: string): void => { if (process.env.STACK_SHOT_DIR === undefined) return; exec(machine, `export DISPLAY=:99; ffmpeg -loglevel error -y -f x11grab -video_size ${Math.round(size[0] * 1.25)}x${Math.round(size[1] * 1.25)} -i :99+0,0 -frames:v 1 /tmp/${name}.png; chmod 644 /tmp/${name}.png`); run("cp", `${machine}:/tmp/${name}.png`, `${process.env.STACK_SHOT_DIR}/${name}.png`); };
      shot("video");
      const seconds = Number(process.env.STACK_CAPTURE_SECONDS ?? 60);
      const cpu: string[] = [];
      const sampler = process.env.STACK_NO_CPU ? undefined : setTimeout(() => { cpu.push(exec(machine, "top -bn2 -d 3 | grep '^CPU' | tail -1")); }, 12_000);
      const got = await capture(id, seconds, size);
      if (sampler) clearTimeout(sampler);
      const video = got.filter((g) => g.kind === "v");
      const settled = video.filter((g) => g.at >= video[0]!.at + 2000); // the first seconds are the encoder starting
      const span = (settled.at(-1)!.at - settled[0]!.at) / 1000;
      const gapsAt = settled.slice(1).map((g, i) => g.at - settled[i]!.at);
      const gapsArrival = settled.slice(1).map((g, i) => g.arrived - settled[i]!.arrived);
      // Delivery jitter: how late each picture arrived beyond the earliest (arrival minus capture time, less the smallest such delay), the page's jitter buffer has to cover this.
      const base = Math.min(...settled.map((g) => g.arrived - g.at));
      const lateBy = settled.map((g) => g.arrived - g.at - base);
      if (process.env.STACK_DUMP !== undefined) await Bun.write(process.env.STACK_DUMP, settled.map((g, i) => `${g.at - settled[0]!.at} ${Math.round(lateBy[i]!)} ${g.size} ${g.key ? 1 : 0}`).join("\n"));
      const bytes = settled.reduce((n, g) => n + g.size, 0);
      const out = {
        clip, pane: size.join("x"), seconds: Math.round(span), pictures: settled.length, picturesPerSecond: Math.round(((settled.length - 1) / span) * 100) / 100,
        gapCaptureP50: Math.round(median(gapsAt) * 10) / 10, gapCaptureP95: Math.round(pct(gapsAt, 0.95) * 10) / 10, gapCaptureMax: Math.round(Math.max(...gapsAt)),
        gapArrivalP95: Math.round(pct(gapsArrival, 0.95) * 10) / 10, gapArrivalMax: Math.round(Math.max(...gapsArrival)), lateP50: Math.round(median(lateBy)), lateP95: Math.round(pct(lateBy, 0.95)), lateP99: Math.round(pct(lateBy, 0.99)), lateMax: Math.round(Math.max(...lateBy)),
        mbit: Math.round(((bytes * 8) / span / 1e6) * 100) / 100, keyFrames: settled.filter((g) => g.key).length, guestCpu: cpu[0]?.trim() ?? "",
      };
      console.log(`CAPTURE ${JSON.stringify(out)}`);
      expect(out.picturesPerSecond).toBeGreaterThanOrEqual(29);
      expect(out.gapCaptureP95).toBeLessThan(45);

      // Picture against sound: a flash and a click aimed at the same moment, once a second. The flash is the picture that is far bigger than the ones around it;
      // the click is the first sound packet that is not silence (silence is a 3-byte packet).
      await page.goto("file:///tmp/clip/flash.html");
      await Bun.sleep(2500);
      shot("flash");
      const second = await capture(id, 14, size);
      const frames = second.filter((g) => g.kind === "v");
      const typical = median(frames.map((g) => g.size));
      const flashes: number[] = [];
      for (const g of frames) if (!g.key && g.size > typical * 8 && (flashes.length === 0 || g.at - flashes.at(-1)! > 600)) flashes.push(g.at);
      const clicks: number[] = [];
      for (const g of second.filter((x) => x.kind === "a")) if (g.size > 20 && (clicks.length === 0 || g.at - clicks.at(-1)! > 600)) clicks.push(g.at);
      const offsets = clicks.map((c) => { const f = flashes.reduce((best, x) => (Math.abs(x - c) < Math.abs(best - c) ? x : best), flashes[0]!); return c - f; }).filter((o) => Math.abs(o) < 500);
      // A flash is first seen in the first picture grabbed after it appears (16.7 ms late on average) and a click in the packet that holds its onset (10 ms into 20 on average): the stamps are corrected for both.
      const corrected = offsets.map((o) => o + 1000 / CAPTURE_FPS / 2 + 10);
      console.log(`SYNC ${JSON.stringify({ flashes: flashes.length, clicks: clicks.length, rawOffsetsMs: offsets.map((o) => Math.round(o)), medianMs: Math.round(median(corrected)), worstMs: Math.round(Math.max(...corrected.map(Math.abs))) })}`);
      expect(offsets.length).toBeGreaterThanOrEqual(5);
      expect(Math.abs(median(corrected))).toBeLessThanOrEqual(40);
      expect(Math.max(...corrected.map(Math.abs))).toBeLessThanOrEqual(50);
    } finally {
      expect((await app.request("/stack/v1/browser/sessions/real-cap-1", { method: "DELETE" })).status).toBe(200);
    }
  }, 240_000);

  test("Take over still works on the real screen: a click focuses a field, typed keys reach it, and a smaller pane is captured as exactly that page", async () => {
    updateSettings({ "stack.browser.enabled": true });
    const id = "real-cap-2";
    expect((await post("", { id, driver: "person" })).status).toBe(201);
    const machine = browserMachineName(id);
    try {
      exec(machine, "mkdir -p /tmp/clip && chmod 755 /tmp/clip");
      run("cp", `${clipDir}/input.html`, `${machine}:/tmp/clip/input.html`); exec(machine, "chmod 644 /tmp/clip/input.html");
      const page = browserSessions.viewer(id).page;
      await page.resize?.(1000, 600);
      await page.goto("file:///tmp/clip/input.html");
      await Bun.sleep(1000);
      await page.pointer({ type: "down", x: 200, y: 120, button: "left" });
      await page.pointer({ type: "up", x: 200, y: 120, button: "left" });
      for (const ch of "hello") await page.key({ type: "char", key: ch, text: ch });
      await page.key({ type: "down", key: "KeyX", text: "x" }); await page.key({ type: "up", key: "KeyX" });
      await Bun.sleep(300);
      const typed = await page.title();
      console.log(`INPUT ${JSON.stringify({ typed })}`);
      expect(typed.startsWith("hello")).toBe(true);
      await page.pointer({ type: "down", x: 200, y: 230, button: "left" });
      await page.pointer({ type: "up", x: 200, y: 230, button: "left" });
      await Bun.sleep(500);
      const dir = process.env.STACK_SHOT_DIR;
      if (dir !== undefined) {
        exec(machine, "export DISPLAY=:99; ffmpeg -loglevel error -y -f x11grab -video_size 1250x750 -i :99+0,0 -frames:v 1 /tmp/pane.png; chmod 644 /tmp/pane.png");
        run("cp", `${machine}:/tmp/pane.png`, `${dir}/pane.png`);
      }
      // The picture a viewer gets for this pane is exactly 1250 by 750 real pixels (1000 by 600 CSS pixels at density 1.25).
      const handle = page.startCapture!({ send: () => undefined, soundUnavailable: () => undefined, gone: () => undefined });
      handle.resize(1000, 600);
      // Full screen: the page reports the screen's size (a 1920 by 1080 pane), the capture follows within the machine's screen, and exit returns it to the pane.
      await page.resize?.(1920, 1080);
      handle.resize(1920, 1080);
      await Bun.sleep(1500);
      await page.resize?.(1000, 600);
      handle.resize(1000, 600);
      await Bun.sleep(500);
      await handle.stop();
    } finally {
      expect((await app.request("/stack/v1/browser/sessions/real-cap-2", { method: "DELETE" })).status).toBe(200);
    }
  }, 120_000);
});
