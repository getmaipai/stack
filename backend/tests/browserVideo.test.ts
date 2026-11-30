import { describe, expect, test } from "bun:test";
import { AccessUnitSplitter, ffmpegArgs, isVideoFrame, videoFrame, VIDEO_MARKER } from "@/lib/browserVideo";

const nal = (type: number, ...body: number[]): number[] => [0, 0, 0, 1, type, ...body];
const AUD = nal(0x09, 0xf0);
const SPS = nal(0x67, 1, 2, 3);
const IDR = nal(0x65, 9, 9);
const SLICE = nal(0x41, 7);

describe("AccessUnitSplitter", () => {
  test("splits at each access unit delimiter and marks the ones holding an IDR picture as keys", () => {
    const splitter = new AccessUnitSplitter();
    const stream = new Uint8Array([...AUD, ...SPS, ...IDR, ...AUD, ...SLICE, ...AUD, ...SLICE]);
    const units = splitter.push(stream);
    expect(units.length).toBe(2); // the third one is still open: its end is the next delimiter
    expect(units[0]!.key).toBe(true);
    expect([...units[0]!.data]).toEqual([...AUD, ...SPS, ...IDR]);
    expect(units[1]!.key).toBe(false);
  });
  test("a unit split across chunks, even inside a start code, comes out whole", () => {
    const splitter = new AccessUnitSplitter();
    const all = [...AUD, ...IDR, ...AUD, ...SLICE, ...AUD];
    const out = [];
    for (const byte of all) out.push(...splitter.push(new Uint8Array([byte])));
    expect(out.length).toBe(2);
    expect([...out[0]!.data]).toEqual([...AUD, ...IDR]);
    expect(out[0]!.key).toBe(true);
    expect([...out[1]!.data]).toEqual([...AUD, ...SLICE]);
  });
  test("bytes before the first delimiter are dropped", () => {
    const splitter = new AccessUnitSplitter();
    expect(splitter.push(new Uint8Array([5, 5, 5, ...AUD, ...SLICE, ...AUD])).map((u) => [...u.data])).toEqual([[...AUD, ...SLICE]]);
  });
});

describe("video frames", () => {
  test("a frame carries marker, key flag, sequence number, capture time and the unit", () => {
    const frame = videoFrame(7, true, 1234.5, new Uint8Array([1, 2, 3]));
    expect(frame[0]).toBe(VIDEO_MARKER);
    expect(frame[1]).toBe(1);
    const view = new DataView(frame.buffer);
    expect(view.getUint32(2)).toBe(7);
    expect(view.getFloat64(6)).toBe(1234.5);
    expect([...frame.slice(14)]).toEqual([1, 2, 3]);
    expect(isVideoFrame(frame)).toBe(true);
    expect(isVideoFrame(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
  });
});

describe("ffmpegArgs", () => {
  test("hardware encoder: low latency, even size, access unit delimiters, frames as they come", () => {
    const args = ffmpegArgs("h264_videotoolbox").join(" ");
    expect(args).toContain("-f image2pipe");
    expect(args).toContain("-use_wallclock_as_timestamps 1");
    expect(args).toContain("-c:v h264_videotoolbox");
    expect(args).toContain("-realtime 1");
    expect(args).toContain("h264_metadata=aud=insert");
    expect(args).toContain("scale=trunc(iw/2)*2:trunc(ih/2)*2");
    expect(args).toContain("-b:v 6M");
    expect(args.endsWith("-flush_packets 1 -f h264 pipe:1")).toBe(true);
  });
  test("software encoder uses zero latency x264 with a bitrate cap", () => {
    const args = ffmpegArgs("libx264").join(" ");
    expect(args).toContain("-tune zerolatency");
    expect(args).toContain("-preset ultrafast");
    expect(args).toContain("-maxrate 6M");
  });
});

import { VideoFeed } from "@/lib/browserVideo";

function fakeFeed() {
  const runs: Array<{ pushed: Uint8Array[]; stopped: boolean; emit: (key: boolean) => void }> = [];
  const sent: Uint8Array[] = [];
  let time = 0;
  const feed = new VideoFeed({
    send: (frame) => sent.push(frame),
    start: (onUnit) => {
      const run = { pushed: [] as Uint8Array[], stopped: false, emit: (key: boolean) => onUnit({ key, data: new Uint8Array([1, 2]) }) };
      runs.push(run);
      return { push: (j: Uint8Array) => run.pushed.push(j), stop: () => { run.stopped = true; } };
    },
    now: () => time,
  });
  return { feed, runs, sent, tick: (ms: number) => { time += ms; } };
}
const jpeg = (n: number): Uint8Array => new Uint8Array([0xff, 0xd8, n]);

describe("VideoFeed", () => {
  test("off: pictures are not encoded and the caller is told to send JPEG", () => {
    const { feed, runs } = fakeFeed();
    expect(feed.frame(jpeg(1), 100, 100)).toBe(false);
    expect(runs.length).toBe(0);
  });
  test("on: the newest picture seen so far starts the run at once, later ones follow, and the caller sends no JPEG", () => {
    const { feed, runs } = fakeFeed();
    feed.frame(jpeg(1), 100, 100);
    feed.on();
    expect(runs[0]!.pushed.length).toBe(1);
    expect(feed.frame(jpeg(2), 100, 100)).toBe(true);
    expect(runs[0]!.pushed.length).toBe(2);
  });
  test("a new picture size restarts the encoder with that picture", () => {
    const { feed, runs } = fakeFeed();
    feed.on();
    feed.frame(jpeg(1), 100, 100);
    feed.frame(jpeg(2), 120, 100);
    expect(runs.length).toBe(2);
    expect(runs[0]!.stopped).toBe(true);
    expect(runs[1]!.pushed.length).toBe(1);
  });
  test("a key frame request restarts the run with the last picture, at most every 400 ms", () => {
    const { feed, runs, tick } = fakeFeed();
    feed.on();
    feed.frame(jpeg(1), 100, 100);
    tick(2000);
    feed.keyframe();
    expect(runs.length).toBe(2);
    expect(runs[1]!.pushed.length).toBe(1);
    tick(200);
    feed.keyframe();
    expect(runs.length).toBe(2);
    tick(300);
    feed.keyframe();
    expect(runs.length).toBe(3);
  });
  test("units go out as numbered video frames, the numbering continuing across restarts", () => {
    const { feed, runs, sent, tick } = fakeFeed();
    feed.on(); feed.frame(jpeg(1), 100, 100);
    runs[0]!.emit(true); runs[0]!.emit(false);
    tick(2000); feed.keyframe();
    runs[1]!.emit(true);
    expect(sent.map((f) => new DataView(f.buffer).getUint32(2))).toEqual([0, 1, 2]);
    expect(sent.map((f) => f[1])).toEqual([1, 0, 1]);
  });
  test("a unit from a run that was replaced is dropped", () => {
    const { feed, runs, sent, tick } = fakeFeed();
    feed.on(); feed.frame(jpeg(1), 100, 100);
    tick(2000); feed.keyframe();
    runs[0]!.emit(true);
    expect(sent.length).toBe(0);
  });
  test("off stops the run", () => {
    const { feed, runs } = fakeFeed();
    feed.on(); feed.off();
    expect(runs[0]!.stopped).toBe(true);
    expect(feed.frame(jpeg(1), 1, 1)).toBe(false);
  });
});

import { parseInput } from "@/routes/browserStream";
describe("viewer messages", () => {
  test("video on or off and a key frame request are understood", () => {
    expect(parseInput('{"t":"video","on":true}')).toEqual({ video: true });
    expect(parseInput('{"t":"video","on":false}')).toEqual({ video: false });
    expect(parseInput('{"t":"video"}')).toBeNull();
    expect(parseInput('{"t":"keyframe"}')).toEqual({ keyframe: true });
  });
});

import { startVideoEncoder, videoEncoderAvailable } from "@/lib/browserVideo";
describe("real ffmpeg", () => {
  test("pictures in, key frame first, delta frames after, one unit per picture", async () => {
    const found = await videoEncoderAvailable();
    if (found === null) return; // no ffmpeg here: the viewer keeps JPEG
    const gen = Bun.spawnSync([found.bin, "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1281x721:rate=10", "-frames:v", "10", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"]);
    const all = new Uint8Array(gen.stdout);
    // split the mjpeg stream at SOI markers
    const pics: Uint8Array[] = []; let from = 0;
    for (let i = 2; i + 1 < all.length; i += 1) if (all[i] === 0xff && all[i + 1] === 0xd8) { pics.push(all.slice(from, i)); from = i; }
    pics.push(all.slice(from));
    expect(pics.length).toBe(10);
    const units: Array<{ key: boolean; size: number }> = [];
    const run = startVideoEncoder(found.bin, found.encoder, (u) => units.push({ key: u.key, size: u.data.length }), () => undefined);
    for (const pic of pics) { run.push(pic); await Bun.sleep(45); }
    const until = Date.now() + 5000;
    while (units.length < 8 && Date.now() < until) await Bun.sleep(50);
    run.stop();
    expect(units.length).toBeGreaterThanOrEqual(7); // the first picture or two only set the stream up
    expect(units[0]!.key).toBe(true);
    expect(units.slice(1).every((u) => !u.key)).toBe(true);
  }, 15_000);
});

describe("VideoFeed thinning", () => {
  test("pictures closer than the gap are thinned, the newest waits and is sent after the gap, and nothing is lost on a still page", () => {
    const runs: Uint8Array[][] = [];
    const timers: Array<() => void> = [];
    let time = 1000;
    const feed = new VideoFeed({
      send: () => undefined, now: () => time, minGapMs: 33,
      start: () => { const pushed: Uint8Array[] = []; runs.push(pushed); return { push: (j: Uint8Array) => pushed.push(j), stop: () => undefined }; },
      later: (fn) => { timers.push(fn); return () => undefined; },
    });
    feed.on();
    feed.frame(jpeg(1), 10, 10); // starts the run and goes in at once
    time += 16; feed.frame(jpeg(2), 10, 10); // too soon: held
    time += 5; feed.frame(jpeg(3), 10, 10); // too soon: replaces the held one
    expect(runs[0]!.length).toBe(1);
    expect(timers.length).toBe(1);
    time += 20; timers[0]!();
    expect(runs[0]!.map((j) => j[2])).toEqual([1, 3]);
  });
});

describe("VideoFeed capture stamps", () => {
  test("a unit carries the arrival time of the picture it came from, oldest picture first", () => {
    const sent: Uint8Array[] = [];
    const emits: Array<(u: { key: boolean; data: Uint8Array }) => void> = [];
    let time = 5000;
    const feed = new VideoFeed({
      send: (f) => sent.push(f), now: () => time, minGapMs: 0,
      start: (onUnit) => { emits.push(onUnit); return { push: () => undefined, stop: () => undefined }; },
    });
    feed.on();
    feed.frame(jpeg(1), 10, 10); time += 33; feed.frame(jpeg(2), 10, 10); time += 33; feed.frame(jpeg(3), 10, 10);
    time += 90; // the encoder is a few pictures behind
    emits[0]!({ key: true, data: new Uint8Array([1]) });
    emits[0]!({ key: false, data: new Uint8Array([1]) });
    const stamps = sent.map((f) => new DataView(f.buffer).getFloat64(6));
    expect(stamps).toEqual([5000, 5033]);
  });
  test("a picture the encoder never answered cannot push the stamps further and further behind", () => {
    const sent: Uint8Array[] = [];
    const emits: Array<(u: { key: boolean; data: Uint8Array }) => void> = [];
    let time = 0;
    const feed = new VideoFeed({ send: (f) => sent.push(f), now: () => time, start: (onUnit) => { emits.push(onUnit); return { push: () => undefined, stop: () => undefined }; } });
    feed.on();
    for (let i = 0; i < 40; i += 1) { time += 33; feed.frame(jpeg(i), 10, 10); }
    emits[0]!({ key: true, data: new Uint8Array([1]) });
    const stamp = new DataView(sent[0]!.buffer).getFloat64(6);
    expect(time - stamp).toBeLessThanOrEqual(33 * 6); // at most six pictures behind the newest
  });
});

describe("VideoFeed real capture time", () => {
  test("the stamp is the time the guest made the picture when it is known, even when the picture waited its turn", () => {
    const sent: Uint8Array[] = []; const emits: Array<(u: { key: boolean; data: Uint8Array }) => void> = []; const timers: Array<() => void> = [];
    let time = 9000;
    const feed = new VideoFeed({ send: (f) => sent.push(f), now: () => time, minGapMs: 28, later: (fn) => { timers.push(fn); return () => undefined; }, start: (onUnit) => { emits.push(onUnit); return { push: () => undefined, stop: () => undefined }; } });
    feed.on();
    feed.frame(jpeg(1), 10, 10, 8900);
    time += 10; feed.frame(jpeg(2), 10, 10, 8910); // held for the gap
    time += 20; timers[0]!();
    emits[0]!({ key: true, data: new Uint8Array([1]) }); emits[0]!({ key: false, data: new Uint8Array([1]) });
    expect(sent.map((f) => new DataView(f.buffer).getFloat64(6))).toEqual([8900, 8910]);
  });
});

describe("VideoFeed counters", () => {
  test("a report says how many pictures came in, how many units went out, how many restarts and the data rate, then starts over", () => {
    const emits: Array<(u: { key: boolean; data: Uint8Array }) => void> = [];
    let time = 0;
    const feed = new VideoFeed({ send: () => undefined, now: () => time, start: (onUnit) => { emits.push(onUnit); return { push: () => undefined, stop: () => undefined }; } });
    feed.on();
    for (let i = 0; i < 10; i += 1) { time += 100; feed.frame(jpeg(i), 10, 10); }
    emits[0]!({ key: true, data: new Uint8Array(1000) }); emits[0]!({ key: false, data: new Uint8Array(500) });
    time += 2000; feed.keyframe();
    const report = feed.report(5000);
    expect(report).toEqual({ picturesIn: 10, unitsOut: 2, keyUnits: 1, restarts: 2, kbps: 2.4, picturesPerSecond: 2, unitsPerSecond: 0.4 });
    expect(feed.report(5000)).toEqual({ picturesIn: 0, unitsOut: 0, keyUnits: 0, restarts: 0, kbps: 0, picturesPerSecond: 0, unitsPerSecond: 0 });
  });
});
