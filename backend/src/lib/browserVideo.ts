// BROWSER-16: the hosted browser's picture as H.264 video. Chromium's screencast only gives JPEG, so each viewer that asks for video gets
// one ffmpeg on this computer: the screencast JPEGs go in, an Annex B H.264 stream comes out (VideoToolbox hardware on a Mac, x264 otherwise),
// cut into access units and sent as binary viewer-socket frames: marker 0x56, flags (bit 0 = key), sequence (uint32), capture time (ms,
// float64), the unit. JPEG stays the fallback for a viewer that cannot decode H.264 and for a computer with no ffmpeg.
// Frames reach the encoder only when the page changes, so a still page costs nothing. Per viewer, so a late viewer starts with a key frame.
import { existsSync } from "node:fs";

export const VIDEO_MARKER = 0x56;
export const VIDEO_HEADER_BYTES = 14;
/** Target ceiling in megabits a second; motion is cheaper than the JPEG stream was (about 48) and stays under a home link. */
export const VIDEO_MBIT = 6;
const PAD_REPEATS = 8;
/** The encoder is about three pictures behind; more than six unanswered pictures means it dropped some. */
const MAX_PICTURES_BEHIND = 6;

export function videoFrame(sequence: number, key: boolean, captureMs: number, unit: Uint8Array): Uint8Array {
  const frame = new Uint8Array(VIDEO_HEADER_BYTES + unit.length);
  frame[0] = VIDEO_MARKER;
  frame[1] = key ? 1 : 0;
  const view = new DataView(frame.buffer);
  view.setUint32(2, sequence >>> 0);
  view.setFloat64(6, captureMs);
  frame.set(unit, VIDEO_HEADER_BYTES);
  return frame;
}
export const isVideoFrame = (bytes: Uint8Array): boolean => bytes.length > VIDEO_HEADER_BYTES && bytes[0] === VIDEO_MARKER;

export interface AccessUnit { key: boolean; data: Uint8Array }

const nalType = (byte: number): number => byte & 0x1f;

/**
 * Cuts an Annex B stream into access units at its delimiter NAL units (type 9), which ffmpeg is told to insert. A unit is handed on when
 * the next delimiter arrives, so one frame is always held until the next; the encoder runs at zero latency, so that is the next frame, and a
 * `flush()` on a still page releases it.
 */
export class AccessUnitSplitter {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): AccessUnit[] {
    const joined = new Uint8Array(this.buffer.length + chunk.length);
    joined.set(this.buffer); joined.set(chunk, this.buffer.length);
    this.buffer = joined;
    const starts: number[] = [];
    for (let i = 0; i + 4 < joined.length; i += 1) {
      if (joined[i] === 0 && joined[i + 1] === 0 && joined[i + 2] === 0 && joined[i + 3] === 1 && nalType(joined[i + 4]!) === 9) starts.push(i);
    }
    if (starts.length === 0) { this.buffer = joined.slice(Math.max(0, joined.length - 4)); return []; }
    const out: AccessUnit[] = [];
    for (let k = 0; k + 1 < starts.length; k += 1) out.push(this.unit(joined.subarray(starts[k]!, starts[k + 1]!)));
    this.buffer = joined.slice(starts[starts.length - 1]!);
    return out;
  }

  /** The unit still being held: complete once the encoder has handed over everything it has for a frame. */
  flush(): AccessUnit | null {
    if (this.buffer.length < 6) return null;
    const unit = this.unit(this.buffer);
    this.buffer = new Uint8Array(0);
    return unit;
  }

  private unit(bytes: Uint8Array): AccessUnit {
    let key = false;
    for (let i = 0; i + 4 < bytes.length; i += 1) {
      if (bytes[i] === 0 && bytes[i + 1] === 0 && (bytes[i + 2] === 1 || (bytes[i + 2] === 0 && bytes[i + 3] === 1))) {
        const at = bytes[i + 2] === 1 ? i + 3 : i + 4;
        if (at < bytes.length && nalType(bytes[at]!) === 5) { key = true; break; }
      }
    }
    return { key, data: bytes.slice() };
  }
}

export type VideoEncoderName = "h264_videotoolbox" | "libx264";

/** ffmpeg's arguments: JPEG pictures on stdin as they arrive (their own arrival times), H.264 Annex B on stdout, no buffering. */
export function ffmpegArgs(encoder: VideoEncoderName, mbit: number = VIDEO_MBIT): string[] {
  const input = ["-hide_banner", "-loglevel", "error", "-fflags", "nobuffer", "-probesize", "32", "-analyzeduration", "0", "-use_wallclock_as_timestamps", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0"];
  const filter = ["-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p", "-fps_mode", "passthrough", "-enc_time_base", "1/90000"];
  const codec = encoder === "h264_videotoolbox"
    ? ["-c:v", "h264_videotoolbox", "-realtime", "1", "-prio_speed", "1", "-bf", "0", "-profile:v", "high", "-b:v", `${mbit}M`, "-maxrate", `${mbit}M`, "-g", "30"]
    : ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "high", "-crf", "26", "-maxrate", `${mbit}M`, "-bufsize", `${mbit / 2}M`, "-g", "30", "-x264-params", "aud=1"];
  return [...input, ...filter, ...codec, "-bsf:v", "h264_metadata=aud=insert", "-flush_packets", "1", "-f", "h264", "pipe:1"];
}

const CANDIDATES = (): string[] => [process.env.STACK_FFMPEG_BIN ?? "", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].filter((p) => p !== "");

let probed: { bin: string; encoder: VideoEncoderName } | null | undefined;
/**
 * The ffmpeg to use and its H.264 encoder: x264 (measured 2026-11-29: about 50 ms from picture to unit; VideoToolbox holds five pictures inside
 * and measured 170 to 220 ms, which a person typing feels, though it uses a fifth of the CPU). STACK_VIDEO_HARDWARE=1 prefers VideoToolbox.
 * Returns null when this computer has none (the viewer then keeps JPEG). Probed once.
 */
export async function videoEncoderAvailable(): Promise<{ bin: string; encoder: VideoEncoderName } | null> {
  if (probed !== undefined) return probed;
  probed = null;
  for (const bin of CANDIDATES()) {
    if (!existsSync(bin)) continue;
    try {
      const run = Bun.spawn([bin, "-hide_banner", "-encoders"], { stdout: "pipe", stderr: "ignore" });
      const text = await new Response(run.stdout).text();
      const encoder: VideoEncoderName | null = process.env.STACK_VIDEO_HARDWARE === "1" && /h264_videotoolbox/.test(text) ? "h264_videotoolbox" : /libx264/.test(text) ? "libx264" : /h264_videotoolbox/.test(text) ? "h264_videotoolbox" : null;
      if (encoder !== null) { probed = { bin, encoder }; break; }
    } catch { /* try the next one */ }
  }
  return probed;
}
export const resetVideoProbeForTests = (): void => { probed = undefined; };

export interface VideoEncoderRun {
  /** Hand over one screencast JPEG. */
  push(jpeg: Uint8Array): void;
  stop(): void;
}

/**
 * One encoder run. `onUnit` gets each access unit; `onEnd` fires if ffmpeg dies by itself. The caller restarts a run
 * for a new picture size or a key frame request (a fresh run always begins with a key frame).
 */
export function startVideoEncoder(bin: string, encoder: VideoEncoderName, onUnit: (unit: AccessUnit) => void, onEnd: () => void): VideoEncoderRun {
  const child = Bun.spawn([bin, ...ffmpegArgs(encoder)], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const splitter = new AccessUnitSplitter();
  let stopped = false;
  let flushTimer: ReturnType<typeof setTimeout> | undefined;
  const emit = (unit: AccessUnit): void => { if (!stopped) onUnit(unit); };
  void (async () => {
    try {
      for await (const chunk of child.stdout) {
        for (const unit of splitter.push(chunk)) emit(unit);
        // A still page sends no next frame, so the unit held for its delimiter is released shortly after the encoder goes quiet.
        if (flushTimer !== undefined) clearTimeout(flushTimer);
        flushTimer = setTimeout(() => { const held = splitter.flush(); if (held !== null) emit(held); }, 40);
      }
    } catch { /* ffmpeg went away */ }
    if (flushTimer !== undefined) clearTimeout(flushTimer);
    if (!stopped) onEnd();
  })();
  // ffmpeg's JPEG reader knows a picture has ended only when it sees the next one's start (FF D8). So each picture is written without its own
  // start marker and followed by the next one's: the picture is complete at once, and a still page's last picture is not held back.
  const SOI = new Uint8Array([0xff, 0xd8]);
  const write = (jpeg: Uint8Array): void => {
    try { child.stdin.write(jpeg[0] === 0xff && jpeg[1] === 0xd8 ? jpeg.subarray(2) : jpeg); child.stdin.write(SOI); void child.stdin.flush(); } catch { /* ended */ }
  };
  try { child.stdin.write(SOI); } catch { /* ended */ }
  // VideoToolbox keeps the last few pictures inside until more arrive, which would leave a still page showing an old picture. When the
  // page goes quiet the last picture is written again a few times (a repeat costs a few hundred bytes), which pushes the real one out.
  let lastJpeg: Uint8Array | null = null;
  let padLeft = 0;
  let lastAt = 0;
  const padTimer = encoder === "h264_videotoolbox" ? setInterval(() => { if (padLeft > 0 && lastJpeg !== null && !stopped && Date.now() - lastAt > 45) { padLeft -= 1; write(lastJpeg); } }, 25) : undefined;
  return {
    push(jpeg) {
      if (stopped || jpeg.length < 4) return;
      lastJpeg = jpeg; lastAt = Date.now(); padLeft = padTimer === undefined ? 0 : PAD_REPEATS;
      write(jpeg);
    },
    stop() { stopped = true; if (padTimer !== undefined) clearInterval(padTimer); if (flushTimer !== undefined) clearTimeout(flushTimer); try { child.stdin.end(); } catch { /* ended */ } child.kill(); },
  };
}

/**
 * One viewer's video: owns the encoder run, restarts it for a new picture size or a key frame request (a fresh run starts with a key frame),
 * and numbers the frames it sends so the page can see a gap. `frame()` says whether the caller should skip sending the JPEG.
 */
export class VideoFeed {
  private run: { push(jpeg: Uint8Array): void; stop(): void } | null = null;
  private runId = 0;
  private sequence = 0;
  private last: { jpeg: Uint8Array; width: number; height: number } | null = null;
  private runSize = "";
  /** When each picture handed to the encoder arrived, oldest first: a unit takes the oldest, so its stamp is the picture's time, not the encoder's. */
  private stamps: number[] = [];
  private lastRestart = -Infinity;
  active = false;
  private count = { picturesIn: 0, unitsOut: 0, keyUnits: 0, restarts: 0, bytes: 0 };

  constructor(private readonly io: {
    send(frame: Uint8Array): void;
    start(onUnit: (unit: AccessUnit) => void, onEnd: () => void): { push(jpeg: Uint8Array): void; stop(): void };
    now?: () => number;
    onEnd?: () => void;
    /** Pictures closer together than this are thinned (the newest is kept and sent when the gap has passed), so 60 a second becomes 30. */
    minGapMs?: number;
    later?: (fn: () => void, ms: number) => () => void;
  }) {}
  private lastPushAt = -Infinity;
  private pending: Uint8Array | null = null;
  private pendingAt: number | undefined;
  private cancelPending: (() => void) | null = null;

  on(): void { this.active = true; this.restart(); }
  off(): void { this.active = false; this.stopRun(); }

  /** `captureMs` is when the picture was really made (the guest's frame time on this clock); without it, now. */
  frame(jpeg: Uint8Array, width: number, height: number, captureMs?: number): boolean {
    this.last = { jpeg, width, height };
    if (!this.active) return false;
    this.count.picturesIn += 1;
    const size = `${width}x${height}`;
    if (this.run !== null && this.runSize === "") this.runSize = size;
    if (this.run === null || size !== this.runSize) { this.restart(); return true; }
    const gap = this.io.minGapMs ?? 0;
    const now = (this.io.now ?? Date.now)();
    if (gap > 0 && now - this.lastPushAt < gap) {
      this.pending = jpeg; this.pendingAt = captureMs; // the newest one waits; a still page's last picture is therefore never lost
      if (this.cancelPending === null) {
        const later = this.io.later ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
        this.cancelPending = later(() => { this.cancelPending = null; const held = this.pending; const heldAt = this.pendingAt; this.pending = null; if (held !== null && this.run !== null) this.push(held, heldAt); }, Math.max(1, gap - (now - this.lastPushAt)));
      }
      return true;
    }
    this.push(jpeg, captureMs);
    return true;
  }

  private push(jpeg: Uint8Array, captureMs?: number): void {
    const at = (this.io.now ?? Date.now)();
    this.lastPushAt = at;
    this.stamps.push(captureMs ?? at);
    while (this.stamps.length > MAX_PICTURES_BEHIND) this.stamps.shift(); // pictures the encoder dropped would otherwise leave every later stamp too old
    this.run?.push(jpeg);
  }

  /** The page lost frames and needs a new key frame. */
  keyframe(): void {
    const now = (this.io.now ?? Date.now)();
    if (!this.active || now - this.lastRestart < 400) return;
    this.restart();
  }

  private restart(): void {
    this.stopRun();
    this.lastRestart = (this.io.now ?? Date.now)();
    if (!this.active) return;
    this.count.restarts += 1;
    const id = ++this.runId;
    this.runSize = "";
    this.run = this.io.start(
      (unit) => { if (id === this.runId) { this.count.unitsOut += 1; this.count.bytes += unit.data.length + VIDEO_HEADER_BYTES; if (unit.key) this.count.keyUnits += 1; this.io.send(videoFrame(this.sequence++, unit.key, this.stamps.shift() ?? (this.io.now ?? Date.now)(), unit.data)); } },
      () => { if (id === this.runId) { this.run = null; this.active = false; this.io.onEnd?.(); } },
    );
    if (this.last !== null) { this.runSize = `${this.last.width}x${this.last.height}`; this.push(this.last.jpeg); }
  }

  private stopRun(): void { this.stamps = []; this.cancelPending?.(); this.cancelPending = null; this.pending = null; this.runId += 1; this.run?.stop(); this.run = null; }

  /** What this feed did since the last call (which covered `elapsedMs`), for the Stack's log: pictures in, units out, restarts, data rate. */
  report(elapsedMs: number): { picturesIn: number; unitsOut: number; keyUnits: number; restarts: number; kbps: number; picturesPerSecond: number; unitsPerSecond: number } {
    const c = this.count;
    const out = { picturesIn: c.picturesIn, unitsOut: c.unitsOut, keyUnits: c.keyUnits, restarts: c.restarts, kbps: Math.round((c.bytes * 8) / elapsedMs * 10) / 10, picturesPerSecond: Math.round((c.picturesIn / (elapsedMs / 1000)) * 10) / 10, unitsPerSecond: Math.round((c.unitsOut / (elapsedMs / 1000)) * 10) / 10 };
    this.count = { picturesIn: 0, unitsOut: 0, keyUnits: 0, restarts: 0, bytes: 0 };
    return out;
  }
}
