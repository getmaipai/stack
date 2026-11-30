// BROWSER-19: the hosted browser's real-screen capture: sizes, the ffmpeg command, and the feed that turns one process's units into wire frames.
import { describe, expect, test } from "bun:test";
import { AUDIO_ALIGN_MS, CAPTURE_FPS, CaptureFeed, captureArgs, captureCommand, captureSize, isVideoFrame, videoFrame, viewportFor, VIDEO_HEADER_BYTES, VIDEO_MARKER } from "@/lib/browserCapture";
import type { TsUnit } from "@/lib/mpegTs";
import { audioFrame, isAudioFrame } from "@/lib/browserAudio";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "@/lib/browserMachine";

const video = (ptsMs: number, key = false): TsUnit => ({ kind: "video", ptsMs, key, data: new Uint8Array([0, 0, 0, 1, key ? 0x65 : 0x41]) });
const audio = (ptsMs: number): TsUnit => ({ kind: "audio", ptsMs, key: false, data: new Uint8Array([1, 2, 3]) });

describe("captureSize", () => {
  test("is the pane in CSS pixels at the browser's own density, rounded to even pixels (H.264 needs them)", () => {
    expect(captureSize(1600, 1000)).toEqual({ width: 2000, height: 1250 });
    const odd = captureSize(801, 501);
    expect(odd.width % 2).toBe(0);
    expect(odd.height % 2).toBe(0);
  });
  test("never beyond the screen or below a small floor", () => {
    expect(captureSize(9000, 9000)).toEqual({ width: SCREEN_WIDTH, height: SCREEN_HEIGHT });
    expect(captureSize(1, 1).width).toBeGreaterThanOrEqual(320);
  });
});

describe("viewportFor", () => {
  test("is the pane's size inside what the screen holds", () => {
    expect(viewportFor(1200, 700)).toEqual({ width: 1200, height: 700 });
    expect(viewportFor(5000, 5000)).toEqual({ width: 1600, height: 1067 });
    expect(viewportFor(10, 10)).toEqual({ width: 320, height: 240 });
  });

  test("a full screen pane is sized to the screen, capped at what the machine's screen holds, and a pane after exit is its own size again", () => {
    expect(viewportFor(1920, 1080)).toEqual({ width: 1600, height: 1067 });
    expect(viewportFor(1440, 900)).toEqual({ width: 1440, height: 900 });
    expect(viewportFor(3840, 2160)).toEqual({ width: 1600, height: 1067 });
    expect(viewportFor(1000, 600)).toEqual({ width: 1000, height: 600 });
  });
});

describe("captureArgs", () => {
  const joined = (a: string[]): string => a.join(" ");
  test("grabs the real screen at a constant rate with the real pointer left out, and stamps with the clock", () => {
    const text = joined(captureArgs({ width: 2000, height: 1250 }, { audio: false }));
    expect(text).toContain("-f x11grab");
    expect(text).toContain(`-framerate ${CAPTURE_FPS}`);
    expect(text).toContain("-video_size 2000x1250");
    expect(text).toContain("-draw_mouse 0");
    expect(text).toContain("-use_wallclock_as_timestamps 1");
    expect(text).toContain("-i :99+0,0");
    expect(text).toContain("-copyts"); // the wall-clock stamp is kept, so the sound's own process shares this clock
    expect(text).toContain("-fps_mode passthrough");
  });
  test("the picture run is zero-latency H.264 with no sound in it, so a muxer never holds a picture for the sound", () => {
    const args = captureArgs({ width: 2000, height: 1250 }, { audio: false });
    const text = joined(args);
    expect(text).toContain("-tune zerolatency");
    expect(text).toContain("aud=1");
    expect(text).toContain("repeat-headers=1");
    expect(text).not.toContain("pulse");
    expect(text).not.toContain("libopus");
    expect(text).toContain("-f mpegts");
    expect(args.at(-1)).toBe("pipe:1");
  });
  test("the sound run is its own process: the sound server's monitor as 20 ms Opus on the same wall clock, no picture", () => {
    const text = joined(captureArgs({ width: 2000, height: 1250 }, { audio: true }));
    expect(text).toContain("-f pulse");
    expect(text).toContain("-i maipai.monitor");
    expect(text).toContain("-c:a libopus");
    expect(text).toContain("-frame_duration 20");
    expect(text).toContain("-use_wallclock_as_timestamps 1");
    expect(text).toContain("-copyts");
    expect(text).not.toContain("x11grab");
    expect(text).not.toContain("libx264");
  });
  test("the shell line sets the display and the sound server's folder and runs ffmpeg in place", () => {
    const line = captureCommand({ width: 2000, height: 1250 }, { audio: true });
    expect(line).toContain("DISPLAY=:99");
    expect(line).toContain("XDG_RUNTIME_DIR=");
    expect(line).toContain("exec ffmpeg");
  });
  test("a size that is not a whole even number is refused", () => {
    expect(() => captureArgs({ width: 1001, height: 600 }, { audio: false })).toThrow();
  });
});

describe("wire frames", () => {
  test("video: marker, key flag, sequence, capture time, unit", () => {
    const frame = videoFrame(7, true, 1_700_000_000_000.5, new Uint8Array([9]));
    expect(frame[0]).toBe(VIDEO_MARKER);
    expect(frame[1]).toBe(1);
    expect(new DataView(frame.buffer).getUint32(2)).toBe(7);
    expect(new DataView(frame.buffer).getFloat64(6)).toBe(1_700_000_000_000.5);
    expect(frame.length).toBe(VIDEO_HEADER_BYTES + 1);
    expect(isVideoFrame(frame)).toBe(true);
    expect(isAudioFrame(audioFrame(1, new Uint8Array([1])))).toBe(true);
  });
});

describe("CaptureFeed", () => {
  const make = (now = 5_000) => {
    const sent: Uint8Array[] = [];
    const feed = new CaptureFeed({ send: (f) => sent.push(f), now: () => now });
    return { feed, sent };
  };
  const at = (f: Uint8Array): number => new DataView(f.buffer, f.byteOffset).getFloat64(f[0] === VIDEO_MARKER ? 6 : 1);

  test("picture and sound times keep exactly the distance the one process gave them, whatever the arrival times", () => {
    const { feed, sent } = make();
    feed.setSound(true);
    feed.unit(video(1000, true));
    feed.unit(audio(1010)); // arrives long after: the stamp does not care
    feed.unit(video(1033.3));
    expect(sent.length).toBe(3);
    expect(at(sent[1]!) - at(sent[0]!)).toBeCloseTo(10 + AUDIO_ALIGN_MS, 6); // sound carries the one measured alignment constant
    expect(at(sent[2]!) - at(sent[0]!)).toBeCloseTo(33.3, 6);
  });

  test("the first picture is placed at the time it was handed over, so the page's clock offset is right from the start", () => {
    const { feed, sent } = make(5_000);
    feed.unit(video(40_000, true));
    expect(at(sent[0]!)).toBe(5_000);
  });

  test("pictures before the first key frame are dropped; numbers count up one by one", () => {
    const { feed, sent } = make();
    feed.unit(video(0));
    feed.unit(video(33, true));
    feed.unit(video(66));
    expect(sent.length).toBe(2);
    const seq = (f: Uint8Array): number => new DataView(f.buffer, f.byteOffset).getUint32(2);
    expect(seq(sent[1]!) - seq(sent[0]!)).toBe(1);
  });

  test("sound is sent only while sound is on", () => {
    const { feed, sent } = make();
    feed.unit(video(0, true));
    feed.unit(audio(5));
    expect(sent.length).toBe(1);
    feed.setSound(true);
    feed.unit(audio(25));
    expect(sent.length).toBe(2);
    expect(isAudioFrame(sent[1]!)).toBe(true);
    feed.setSound(false);
    feed.unit(audio(45));
    expect(sent.length).toBe(2);
  });

  test("the report says pictures a second, key frames and the gap between pictures, from the source's own times", () => {
    const { feed } = make();
    for (let i = 0; i < 31; i += 1) feed.unit(video(i * 33.3333, i === 0 || i === 30));
    feed.unit(video(31 * 33.3333 + 60)); // one late picture
    const report = feed.report(1000);
    expect(report.unitsOut).toBe(32);
    expect(report.keyUnits).toBe(2);
    expect(report.picturesPerSecond).toBeCloseTo(32, 0);
    expect(report.gapMaxMs).toBeGreaterThan(90);
    expect(report.gapP95Ms).toBeLessThan(40);
    expect(feed.report(1000).unitsOut).toBe(0); // each report covers the time since the last
  });

  test("the report says how late pictures arrived beyond the earliest, so a burst in the pipe shows up in the log", () => {
    let now = 5_000;
    const feed = new CaptureFeed({ send: () => undefined, now: () => now });
    for (let i = 0; i < 40; i += 1) { now = 5_000 + i * 33.3333 + (i === 20 ? 400 : 0); feed.unit(video(i * 33.3333, i === 0)); }
    const report = feed.report(1000);
    expect(report.arrivalLateMaxMs).toBeGreaterThan(390);
    expect(report.arrivalLateMaxMs).toBeLessThan(410);
    expect(report.arrivalLateP95Ms).toBeLessThan(5);
  });

  // The machine's clock is stepped by the container runtime's time sync (measured 2026-11-30: -0.3 s about 32 s after the machine starts). ffmpeg stamps the
  // pictures from that clock, so every picture after the step arrives that much later than its stamp, for good, unless the offset is taken again.
  test("a step of the machine's clock is taken as a new offset within a second or two, so stamps follow the arrival times again", () => {
    let now = 5_000;
    const sent: Uint8Array[] = [];
    const feed = new CaptureFeed({ send: (f) => sent.push(f), now: () => now });
    const FRAME = 1000 / 30;
    for (let i = 0; i < 1800; i += 1) {
      // From picture 60 on, the clock stepped back 340 ms: no picture arrives for 340 ms, and the stamps go on counting by one frame.
      now = 5_000 + i * FRAME + (i >= 60 ? 340 : 0);
      feed.unit(video(i * FRAME, i === 0));
    }
    const lateOf = (k: number): number => 5_000 + k * FRAME + (k >= 60 ? 340 : 0) - at(sent[k]!);
    expect(Math.abs(lateOf(1799))).toBeLessThan(20); // by the end the stamps are on the arrival times again
    expect(Math.abs(lateOf(900))).toBeLessThan(20);
    for (let k = 1; k < sent.length; k += 1) expect(at(sent[k]!)).toBeGreaterThan(at(sent[k - 1]!)); // the stamps never go backwards
    const report = feed.report(60_000);
    expect(report.arrivalLateP95Ms).toBeLessThan(100);
  });

  test("a clock step forward (pictures arrive earlier than their stamps) is followed the same way", () => {
    let now = 5_000;
    const sent: Uint8Array[] = [];
    const feed = new CaptureFeed({ send: (f) => sent.push(f), now: () => now });
    const FRAME = 1000 / 30;
    for (let i = 0; i < 300; i += 1) { now = 5_000 + i * FRAME; feed.unit(video(i * FRAME + (i >= 60 ? 300 : 0), i === 0)); }
    expect(Math.abs(5_000 + 299 * FRAME - at(sent[299]!))).toBeLessThan(20);
  });

  test("a short burst in the pipe is not taken for a clock step", () => {
    let now = 5_000;
    const sent: Uint8Array[] = [];
    const feed = new CaptureFeed({ send: (f) => sent.push(f), now: () => now });
    const FRAME = 1000 / 30;
    for (let i = 0; i < 200; i += 1) { now = 5_000 + i * FRAME + (i >= 60 && i < 66 ? 400 : 0); feed.unit(video(i * FRAME, i === 0)); }
    expect(at(sent[199]!) - 5_000).toBeCloseTo(199 * FRAME, 3);
  });

  test("a restart of the capture starts a new count and a new clock base, and the page is told by the sequence jumping back to a key frame", () => {
    const { feed, sent } = make(1_000);
    feed.unit(video(0, true));
    feed.restarted();
    feed.unit(video(90_000, true)); // a new ffmpeg run counts from zero again
    expect(at(sent[1]!)).toBe(1_000);
    expect(sent.length).toBe(2);
  });
});

import { BrowserCapture, type CaptureRun } from "@/lib/browserCapture";

describe("BrowserCapture", () => {
  const setup = () => {
    const runs: Array<{ size: { width: number; height: number }; audio: boolean; onUnit: (u: TsUnit) => void; onEnd: (why: string, produced: boolean) => void; stopped: boolean }> = [];
    const spawn = ((_m: string, size: { width: number; height: number }, o: { audio: boolean }, onUnit: (u: TsUnit) => void, onEnd: (why: string, produced: boolean) => void): CaptureRun => {
      const run = { size, audio: o.audio, onUnit, onEnd, stopped: false };
      runs.push(run);
      return { async stop() { run.stopped = true; } };
    }) as never;
    const sent: Uint8Array[] = []; const told: string[] = [];
    const capture = new BrowserCapture("m", { width: 2000, height: 1250 }, { send: (f) => sent.push(f), soundUnavailable: () => told.push("sound"), gone: (why) => told.push(`gone:${why}`), restarted: () => told.push("restarted") }, spawn, () => 10_000);
    return { runs, sent, told, capture };
  };

  test("starts the picture run alone, and passes its units to the viewer", () => {
    const { runs, sent, capture } = setup();
    capture.start();
    expect(runs.length).toBe(1);
    expect(runs[0]!.audio).toBe(false);
    runs[0]!.onUnit(video(0, true));
    expect(sent.length).toBe(1);
  });

  test("sound is its own run, started when a viewer turns it on and stopped when it turns it off", () => {
    const { runs, capture } = setup();
    capture.start();
    capture.setSound(true);
    expect(runs.length).toBe(2);
    expect(runs[1]!.audio).toBe(true);
    capture.setSound(true);
    expect(runs.length).toBe(2);
    capture.setSound(false);
    expect(runs[1]!.stopped).toBe(true);
    expect(runs[0]!.stopped).toBe(false);
  });

  test("a new pane size restarts the picture run only; the sound run goes on", () => {
    const { runs, capture } = setup();
    capture.start(); capture.setSound(true);
    capture.setSize({ width: 1000, height: 800 });
    expect(runs.length).toBe(3);
    expect(runs[0]!.stopped).toBe(true);
    expect(runs[1]!.stopped).toBe(false);
  });

  test("a new pane size restarts the run at that size; the same size does nothing", () => {
    const { runs, told, capture } = setup();
    capture.start();
    capture.setSize({ width: 2000, height: 1250 });
    expect(runs.length).toBe(1);
    capture.setSize({ width: 1000, height: 800 });
    expect(runs.length).toBe(2);
    expect(runs[0]!.stopped).toBe(true);
    expect(runs[1]!.size).toEqual({ width: 1000, height: 800 });
    expect(told).toContain("restarted");
  });

  test("units from a run that was replaced are ignored", () => {
    const { runs, sent, capture } = setup();
    capture.start();
    capture.setSize({ width: 1000, height: 800 });
    runs[0]!.onUnit(video(0, true));
    expect(sent.length).toBe(0);
  });

  test("a sound run that ends before any unit means no sound server: the picture goes on and the viewer is told once", () => {
    const { runs, told, capture } = setup();
    capture.start(); capture.setSound(true);
    runs[1]!.onEnd("Cannot connect to pulse", false);
    expect(runs.length).toBe(2);
    expect(told).toEqual(["sound"]);
    expect(capture.setSound(true)).toBe(false);
    expect(runs.length).toBe(2);
  });

  test("a run that dies after working is restarted, and after more than three in 30 s the viewer is told it is gone", () => {
    const { runs, told, capture } = setup();
    capture.start();
    for (let i = 0; i < 3; i += 1) runs.at(-1)!.onEnd("boom", true);
    expect(runs.length).toBe(4);
    runs.at(-1)!.onEnd("boom", true);
    expect(told.at(-1)).toBe("gone:The picture of this browser stopped (boom). Close this session and start a new one.");
    expect(runs.length).toBe(4);
  });

  test("stop ends the run and later events do nothing", async () => {
    const { runs, sent, capture } = setup();
    capture.start();
    await capture.stop();
    expect(runs[0]!.stopped).toBe(true);
    runs[0]!.onUnit(video(0, true));
    expect(sent.length).toBe(0);
  });
});
