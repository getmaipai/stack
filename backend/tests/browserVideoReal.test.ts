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
  g.fillStyle = '#fff'; g.font = '48px sans-serif'; g.fillText('frame ' + t, 40, 80); requestAnimationFrame(draw); }; draw();
  const ctx = new AudioContext(); const osc = ctx.createOscillator(); const gain = ctx.createGain(); osc.frequency.value = 440; gain.gain.value = 0.2; osc.connect(gain).connect(ctx.destination); osc.start(); window.__ctx = ctx; })()`;

/** Seconds of CPU the running ffmpeg encoders have used so far. */
const ffmpegCpu = (): number => Bun.spawnSync(["ps", "-A", "-o", "cputime=,command="]).stdout.toString().split("\n").filter((l) => /ffmpeg .*pipe:0/.test(l)).reduce((sum, l) => { const m = l.trim().match(/^(\d+):([\d.]+)/); return sum + (m ? Number(m[1]) * 60 + Number(m[2]) : 0); }, 0);

describe.skipIf(!real)("video against a real machine", () => {
  test("moving page: JPEG against H.264", async () => {
    updateSettings({ "stack.browser.enabled": true });
    expect((await post("", { id: "real-video-1", driver: "agent" })).status).toBe(201);
    try {
      const page = browserSessions.viewer("real-video-1").page;
      await post("/real-video-1/goto", { address: "https://example.com/" });
      await page.resize?.(Number(process.env.STACK_VIDEO_W ?? 1280), Number(process.env.STACK_VIDEO_H ?? 720));
      const browser = openedBrowserForTests("real-video-1")!;
      const tab = (await browser.pages()).find((p) => p.url().includes("example.com"));
      expect(tab).toBeDefined();
      const clip = process.env.STACK_VIDEO_CLIP;
      if (clip) { // a real video with its own sound, as a person would watch
        const b64 = Buffer.from(await Bun.file(clip).arrayBuffer()).toString("base64");
        await tab!.evaluate(`document.body.innerHTML = '<video id="v" loop style="position:fixed;inset:0;width:100%;height:100%;background:#000" src="data:video/webm;base64,${b64}"></video>'`);
        await tab!.mouse.click(100, 100);
        await tab!.evaluate("document.getElementById('v').play()");
      } else {
        await tab!.evaluate(MOTION);
        await tab!.mouse.click(100, 100); await tab!.evaluate("window.__ctx && window.__ctx.resume()");
      }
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
      const gaps: number[] = []; const stampLag: number[] = []; let lastUnitAt = 0;
      const audioGaps: number[] = []; let audioPackets = 0; let lastAudioAt = 0; let firstAudioAt = 0; let audioLag = 0;
      const audioStartedAt = Date.now();
      const stopAudio = page.startAudio?.((frame) => { const t = Date.now(); if (lastAudioAt > 0) audioGaps.push(t - lastAudioAt); lastAudioAt = t; audioPackets += 1; if (firstAudioAt === 0) firstAudioAt = t; audioLag = t - new DataView(frame.buffer, frame.byteOffset).getFloat64(1); }, () => undefined);
      let videoBytes = 0; let units = 0; let keys = 0; const lags: number[] = []; let arrived = 0; const queue: number[] = [];
      const feed = new VideoFeed({
        send: (frame) => { const t = Date.now(); if (lastUnitAt > 0) gaps.push(t - lastUnitAt); lastUnitAt = t; stampLag.push(t - new DataView(frame.buffer).getFloat64(6)); videoBytes += frame.length; units += 1; if (frame[1] === 1) keys += 1; const at = queue.shift(); if (at !== undefined) lags.push(Date.now() - at); },
        minGapMs: 33,
        start: (onUnit, onEnd) => { const run = startVideoEncoder(found!.bin, found!.encoder, onUnit, onEnd); return { push: (j) => { queue.push(Date.now()); run.push(j); }, stop: () => run.stop() }; },
      });
      feed.on();
      const cpu0 = process.cpuUsage();
      // The guest's own load, sampled mid-run: if Chromium's two CPUs are full, no setting downstream can make the picture steady.
      let guestTop = "";
      const sampler = setTimeout(() => { void (async () => {
        const run = async (args: string[]): Promise<string> => { const p = Bun.spawn(args, { stdout: "pipe", stderr: "ignore" }); return await new Response(p.stdout).text(); };
        const name = (await run(["/opt/homebrew/bin/container", "ls"])).split("\n").map((l) => l.split(/\s+/)[0] ?? "").find((n) => n.includes("real-video-1"));
        if (name) guestTop = await run(["/opt/homebrew/bin/container", "exec", name, "sh", "-c", "top -bn2 -d 2 | grep '^CPU' | tail -1"]);
      })(); }, 6000);
      const ff0 = ffmpegCpu();
      const stopVideo = await page.startScreencast((jpeg, w, h) => { arrived += 1; feed.frame(jpeg, w, h); }, () => true);
      await Bun.sleep(seconds * 1000);
      const ff1 = ffmpegCpu();
      await stopVideo(); feed.off();
      const cpu = process.cpuUsage(cpu0);
      clearTimeout(sampler); console.log(`guest load:\n${guestTop}`);
      await stopAudio?.stop();
      lags.sort((a, b) => a - b);
      const pct = (xs: number[], q: number): number => { const sorted = [...xs].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? -1; };
      console.log(`video unit gaps: median ${pct(gaps, 0.5)} ms, p95 ${pct(gaps, 0.95)} ms, max ${Math.max(...gaps)} ms, stalls over 100 ms: ${gaps.filter((g) => g > 100).length}; unit stamp is ${pct(stampLag, 0.5)} ms older than its arrival (median), p95 ${pct(stampLag, 0.95)} ms`);
      console.log(`sound: first packet after ${firstAudioAt - audioStartedAt} ms, then ${(audioPackets / ((lastAudioAt - firstAudioAt) / 1000)).toFixed(1)} packets/s (50 expected), gaps median ${pct(audioGaps, 0.5)} ms, p95 ${pct(audioGaps, 0.95)} ms, max ${audioGaps.length ? Math.max(...audioGaps) : -1} ms, stamp ${audioLag} ms older than arrival`);
      console.log(`H264 (${found!.encoder}): ${(videoBytes * 8 / seconds / 1e6).toFixed(2)} Mbit/s, ${(units / seconds).toFixed(1)} units/s from ${(arrived / seconds).toFixed(1)} pictures/s, ${keys} key frames, ffmpeg CPU ${((ff1 - ff0) / seconds * 100).toFixed(0)}% of one core, Stack process CPU ${((cpu.user + cpu.system) / 1e6 / seconds * 100).toFixed(0)}% of one core, lag median ${lags[Math.floor(lags.length / 2)] ?? -1} ms p95 ${lags[Math.floor(lags.length * 0.95)] ?? -1} ms`);
      expect(units).toBeGreaterThan(0);
    } finally {
      await app.request("/stack/v1/browser/sessions/real-video-1", { method: "DELETE" });
    }
  }, 180_000);
});
