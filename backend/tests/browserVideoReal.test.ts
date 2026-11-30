// BROWSER-16, opt-in (STACK_REAL_BROWSER=1): the same moving page through the JPEG path and the H.264 path on a real browser machine.
// Prints bytes a second, pictures a second, the encoder's CPU and the delay from a picture reaching the Stack to its video unit leaving.
import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { updateSettings } from "@/settings";
import { browserSessions, openedBrowserForTests } from "@/lib/browserHub";
import { VideoFeed, startVideoEncoder, videoEncoderAvailable } from "@/lib/browserVideo";

const real = process.env.STACK_REAL_BROWSER === "1";
const post = (path: string, body: unknown) => app.request(`/stack/v1/browser/sessions${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const MOTION = `(() => { document.body.innerHTML = ''; const c = document.createElement('canvas'); c.width = innerWidth; c.height = innerHeight; c.style.cssText = 'position:fixed;inset:0'; document.body.append(c);
  const g = c.getContext('2d'); let t = 0; const draw = () => { t += 1; g.fillStyle = '#123'; g.fillRect(0, 0, c.width, c.height);
  for (let i = 0; i < 40; i += 1) { g.fillStyle = 'hsl(' + ((i * 9 + t * 3) % 360) + ',70%,55%)'; g.fillRect((i * 97 + t * (3 + i % 7)) % c.width, (i * 53 + t * 2) % c.height, 180, 120); }
  g.fillStyle = '#fff'; g.font = '48px sans-serif'; g.fillText('frame ' + t, 40, 80); requestAnimationFrame(draw); }; draw(); })()`;

/** Seconds of CPU the running ffmpeg encoders have used so far. */
const ffmpegCpu = (): number => Bun.spawnSync(["ps", "-A", "-o", "cputime=,command="]).stdout.toString().split("\n").filter((l) => /ffmpeg .*pipe:0/.test(l)).reduce((sum, l) => { const m = l.trim().match(/^(\d+):([\d.]+)/); return sum + (m ? Number(m[1]) * 60 + Number(m[2]) : 0); }, 0);

describe.skipIf(!real)("video against a real machine", () => {
  test("moving page: JPEG against H.264", async () => {
    updateSettings({ "stack.browser.enabled": true });
    expect((await post("", { id: "real-video-1", driver: "agent" })).status).toBe(201);
    try {
      const page = browserSessions.viewer("real-video-1").page;
      await post("/real-video-1/goto", { address: "https://example.com/" });
      await page.resize?.(1280, 720);
      const browser = openedBrowserForTests("real-video-1")!;
      const tab = (await browser.pages()).find((p) => p.url().includes("example.com"));
      expect(tab).toBeDefined();
      await tab!.evaluate(MOTION);
      const seconds = Number(process.env.STACK_VIDEO_SECONDS ?? 12);
      // JPEG path as it ships (quality governor included).
      let jpegBytes = 0; let jpegFrames = 0;
      const stopJpeg = await page.startScreencast((jpeg) => { jpegBytes += jpeg.length; jpegFrames += 1; });
      await Bun.sleep(seconds * 1000);
      await stopJpeg();
      console.log(`JPEG: ${(jpegBytes * 8 / seconds / 1e6).toFixed(1)} Mbit/s, ${(jpegFrames / seconds).toFixed(1)} pictures/s`);
      // H.264 path: the same screencast through the feed.
      const found = await videoEncoderAvailable();
      expect(found).not.toBeNull();
      let videoBytes = 0; let units = 0; let keys = 0; const lags: number[] = []; let arrived = 0; const queue: number[] = [];
      const feed = new VideoFeed({
        send: (frame) => { videoBytes += frame.length; units += 1; if (frame[1] === 1) keys += 1; const at = queue.shift(); if (at !== undefined) lags.push(Date.now() - at); },
        minGapMs: 33,
        start: (onUnit, onEnd) => { const run = startVideoEncoder(found!.bin, found!.encoder, onUnit, onEnd); return { push: (j) => { queue.push(Date.now()); run.push(j); }, stop: () => run.stop() }; },
      });
      feed.on();
      const cpu0 = process.cpuUsage();
      const ff0 = ffmpegCpu();
      const stopVideo = await page.startScreencast((jpeg, w, h) => { arrived += 1; feed.frame(jpeg, w, h); }, () => true);
      await Bun.sleep(seconds * 1000);
      const ff1 = ffmpegCpu();
      await stopVideo(); feed.off();
      const cpu = process.cpuUsage(cpu0);
      lags.sort((a, b) => a - b);
      console.log(`H264 (${found!.encoder}): ${(videoBytes * 8 / seconds / 1e6).toFixed(2)} Mbit/s, ${(units / seconds).toFixed(1)} units/s from ${(arrived / seconds).toFixed(1)} pictures/s, ${keys} key frames, ffmpeg CPU ${((ff1 - ff0) / seconds * 100).toFixed(0)}% of one core, Stack process CPU ${((cpu.user + cpu.system) / 1e6 / seconds * 100).toFixed(0)}% of one core, lag median ${lags[Math.floor(lags.length / 2)] ?? -1} ms p95 ${lags[Math.floor(lags.length * 0.95)] ?? -1} ms`);
      expect(units).toBeGreaterThan(0);
    } finally {
      await app.request("/stack/v1/browser/sessions/real-video-1", { method: "DELETE" });
    }
  }, 180_000);
});
