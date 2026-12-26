// BROWSER-19: the hosted browser's picture and sound, captured from the machine's real screen. Chromium runs headful on a virtual screen (Xvfb) in the
// machine, and an ffmpeg there grabs that screen at a constant 30 a second and encodes H.264; a second ffmpeg (only while a viewer has sound on) takes the sound
// server's monitor as Opus. Each writes an MPEG transport stream, both stamped from the machine's wall clock, so they share one clock. This process reads the units (lib/mpegTs.ts) and sends them on the viewer socket:
//   video  marker 0x56, flags (bit 0 = key), sequence (uint32), time (ms, float64), one Annex B access unit
//   sound  marker 0x41, time (ms, float64), one Opus packet
// The time of a unit is its presentation time from the process's clock placed on this computer's clock by one fixed offset for both kinds, so the page
// can play them together. Chromium's own screencast (12 to 20 pictures a second, stamped on arrival, nothing painted in a hidden tab) is gone.
import { SCREEN_DENSITY, SCREEN_DISPLAY, SCREEN_HEIGHT, SCREEN_WIDTH } from "@/lib/browserMachine";
import { AUDIO_RUNTIME_DIR, AUDIO_SINK, audioFrame } from "@/lib/browserAudio";
import { TsDemuxer, TsOrigin, type TsUnit } from "@/lib/mpegTs";

export const VIDEO_MARKER = 0x56;
export const VIDEO_HEADER_BYTES = 14;
export const CAPTURE_FPS = 30;
/** Rate ceiling for the picture in megabits a second; real video at this size stays under it and a still page costs a tenth. */
export const CAPTURE_MBIT = 8;
/**
 * Added to every sound time so the sound and the screen that went with it line up. Measured with a page that aims a click and a flash at the same
 * heard-and-displayed moment (tests/browserCaptureReal.test.ts, Apple container VM, 2 CPUs). With the sound in the picture's own process it was +51. Since
 * 2026-11-30 the sound has its own process (the picture no longer waits for it), the stamps lead differently, and the same page read the click 97 ms late
 * against the flash with +51 in place, so it is now -46.
 */
export const AUDIO_ALIGN_MS = -46;
/** A whole second of pictures this far off their stamps (more than the jitter of the pipe, which stays under 100 ms) is a step of the machine's clock. */
export const STEP_WINDOW_MS = 1000;
export const STEP_MS = 120;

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

export interface CaptureSize { width: number; height: number }

const even = (n: number): number => Math.max(2, Math.round(n / 2) * 2);

/** The picture's size in real pixels for a pane of `cssWidth` by `cssHeight` CSS pixels at the browser's own density (even numbers: H.264 needs them), within the screen. */
export function captureSize(cssWidth: number, cssHeight: number): CaptureSize {
  const width = Math.min(SCREEN_WIDTH, Math.max(320, even(cssWidth * SCREEN_DENSITY)));
  const height = Math.min(SCREEN_HEIGHT, Math.max(240, even(cssHeight * SCREEN_DENSITY)));
  return { width, height };
}

/** The page's window in CSS pixels for a pane: the pane's size within what the screen holds (the screen is 2000 by 1334 real pixels, so 1600 by 1067 at the browser's density). */
export function viewportFor(cssWidth: number, cssHeight: number): { width: number; height: number } {
  return { width: Math.round(Math.max(320, Math.min(Math.floor(SCREEN_WIDTH / SCREEN_DENSITY), cssWidth))), height: Math.round(Math.max(240, Math.min(Math.floor(SCREEN_HEIGHT / SCREEN_DENSITY), cssHeight))) };
}

/** `audio` false is the picture's run, true the sound's run: two processes, because one muxer holds each picture until the sound beside it is ready (measured 2026-11-30: a key press reached the Stack 118 ms later with both in one process, 33 ms with the picture alone). Both stamp from the machine's wall clock and keep it (`-copyts`), so their times are on one clock without sharing a process. */
export interface CaptureOptions { audio: boolean; /** The zero point both runs of one capture share. */ origin?: TsOrigin }

const OUTPUT = ["-f", "mpegts", "-muxdelay", "0", "-muxpreload", "0", "-flush_packets", "1", "-pes_payload_size", "0", "pipe:1"];

/** ffmpeg's arguments inside the machine: the screen's picture, or (`audio`) the sound server's monitor. */
export function captureArgs(size: CaptureSize, o: CaptureOptions): string[] {
  if (!Number.isInteger(size.width) || !Number.isInteger(size.height) || size.width % 2 !== 0 || size.height % 2 !== 0 || size.width < 2 || size.height < 2) {
    throw new Error("The capture size must be whole, even numbers of pixels, like 2000x1250.");
  }
  const clock = ["-thread_queue_size", "512", "-use_wallclock_as_timestamps", "1", "-copyts"];
  const head = ["-hide_banner", "-loglevel", "error", "-nostdin", "-fflags", "nobuffer"];
  if (o.audio) return [...head, ...clock, "-f", "pulse", "-i", `${AUDIO_SINK}.monitor`, "-c:a", "libopus", "-b:a", "96k", "-frame_duration", "20", "-application", "lowdelay", "-ar", "48000", "-ac", "2", ...OUTPUT];
  return [
    ...head,
    ...clock, "-f", "x11grab", "-draw_mouse", "0", "-framerate", String(CAPTURE_FPS), "-video_size", `${size.width}x${size.height}`, "-i", `${SCREEN_DISPLAY}+0,0`,
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-pix_fmt", "yuv420p", "-g", String(CAPTURE_FPS), "-bf", "0",
    "-crf", "24", "-maxrate", `${CAPTURE_MBIT}M`, "-bufsize", `${CAPTURE_MBIT / 2}M`, "-x264-params", "aud=1:repeat-headers=1",
    // Pictures keep the grab's own stamps (`cfr` would count from zero and invent a hundred thousand duplicates against a wall-clock stamp).
    "-fps_mode", "passthrough", ...OUTPUT,
  ];
}

const quote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/** What `container exec ... sh -c` runs: the sound server's folder and the display are set, then ffmpeg replaces the shell. */
export const captureCommand = (size: CaptureSize, o: CaptureOptions): string =>
  `export XDG_RUNTIME_DIR=${AUDIO_RUNTIME_DIR} DISPLAY=${SCREEN_DISPLAY}; exec ffmpeg ${captureArgs(size, o).map(quote).join(" ")}`;

const percentile = (xs: number[], q: number): number => { if (xs.length === 0) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * q))]!; };

export interface CaptureReport { unitsOut: number; keyUnits: number; kbps: number; picturesPerSecond: number; gapP95Ms: number; gapMaxMs: number; arrivalLateP95Ms: number; arrivalLateMaxMs: number; soundPackets: number; restarts: number }

/**
 * Turns a run's units into viewer-socket frames. One offset places the process's clock on this computer's clock (set from the first unit of a run), the same
 * for picture and sound, so their distance is exactly what the process measured. Pictures wait for a key frame; sound goes out only while the viewer has it on.
 */
export class CaptureFeed {
  private base: number | null = null;
  private sequence = 0;
  private haveKey = false;
  private sound = false;
  private lastVideoPts: number | null = null;
  private gaps: number[] = [];
  private late: number[] = [];
  /** Arrivals of the last second: (time here, how far behind its stamp the picture came). A shift of the whole window is the machine's clock stepping, not a burst. */
  private recent: Array<{ t: number; behind: number }> = [];
  private earliest = 0; // the smallest `behind` since the offset was last set: what a picture arriving with nothing in its way would show
  private count = { unitsOut: 0, keyUnits: 0, bytes: 0, soundPackets: 0, restarts: 0 };

  constructor(private readonly io: { send(frame: Uint8Array): void; now?: () => number }) {}

  setSound(on: boolean): void { this.sound = on; }

  /** A new ffmpeg run counts its time from zero again: the offset and the wait for a key frame start over. The sequence keeps counting so the page sees no gap. */
  restarted(): void { this.recent = []; this.earliest = 0; this.base = null; this.haveKey = false; this.lastVideoPts = null; this.count.restarts += 1; }

  unit(u: TsUnit): void {
    if (u.kind === "audio") {
      if (this.base === null) return; // the picture sets the offset; sound before the first picture has nothing to be placed against
      if (!this.sound) return;
      this.count.soundPackets += 1;
      this.io.send(audioFrame(this.base! + u.ptsMs + AUDIO_ALIGN_MS, u.data));
      return;
    }
    if (this.base === null) this.base = (this.io.now ?? Date.now)() - u.ptsMs;
    if (u.key) this.haveKey = true;
    if (!this.haveKey) return;
    if (this.lastVideoPts !== null) { this.gaps.push(u.ptsMs - this.lastVideoPts); if (this.gaps.length > 1200) this.gaps.shift(); }
    this.lastVideoPts = u.ptsMs;
    const t = (this.io.now ?? Date.now)();
    const behind = this.follow(t, t - (this.base! + u.ptsMs));
    this.earliest = Math.min(this.earliest, behind);
    this.late.push(behind - this.earliest); if (this.late.length > 1200) this.late.shift();
    this.count.unitsOut += 1; this.count.bytes += u.data.length + VIDEO_HEADER_BYTES;
    if (u.key) this.count.keyUnits += 1;
    this.io.send(videoFrame(this.sequence++, u.key, this.base! + u.ptsMs, u.data));
  }

  /**
   * The machine's clock is stepped now and then by the container runtime's time sync (measured 2026-11-30: about 0.3 s, 32 s after the machine starts). The
   * stamps come from that clock, so after a step every picture arrives that much later (or earlier) than its stamp, for good, and the page's buffer, sized for
   * a burst, is short by it. When every picture of a whole second is off by more than STEP_MS the offset is taken again; a burst has early pictures in it and is left alone.
   * Returns how far behind its stamp this picture is under the offset in force after the check.
   */
  private follow(t: number, behind: number): number {
    this.recent.push({ t, behind });
    while (this.recent.length > 0 && this.recent[0]!.t < t - STEP_WINDOW_MS) this.recent.shift();
    if (this.recent[0]!.t > t - STEP_WINDOW_MS * 0.9) return behind;
    const shift = Math.min(...this.recent.map((r) => r.behind));
    if (Math.abs(shift) <= STEP_MS) return behind;
    this.base! += shift;
    this.recent = [];
    this.earliest = 0;
    return behind - shift;
  }

  /** What this feed did since the last call (which covered `elapsedMs`), for the Stack's log. */
  report(elapsedMs: number): CaptureReport {
    const seconds = Math.max(0.001, elapsedMs / 1000);
    const out: CaptureReport = {
      unitsOut: this.count.unitsOut, keyUnits: this.count.keyUnits, kbps: Math.round((this.count.bytes * 8) / seconds / 1000),
      picturesPerSecond: Math.round((this.count.unitsOut / seconds) * 10) / 10, gapP95Ms: Math.round(percentile(this.gaps, 0.95) * 10) / 10, gapMaxMs: Math.round((this.gaps.length ? Math.max(...this.gaps) : 0) * 10) / 10,
      arrivalLateP95Ms: Math.round(percentile(this.late, 0.95)), arrivalLateMaxMs: Math.round(this.late.length ? Math.max(...this.late) : 0),
      soundPackets: this.count.soundPackets, restarts: this.count.restarts,
    };
    this.count = { unitsOut: 0, keyUnits: 0, bytes: 0, soundPackets: 0, restarts: 0 };
    this.gaps = [];
    this.late = [];
    return out;
  }
}

export interface CaptureRun { stop(): Promise<void> }

const CONTAINER_BIN = (): string => process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";

/**
 * One ffmpeg run in a machine. Each unit goes to `onUnit`; `onEnd` fires if ffmpeg dies by itself (the machine went away, the screen is not there yet,
 * or the image has no ffmpeg), with what it said on stderr so the log can name the cause.
 */
export function startCaptureRun(machine: string, size: CaptureSize, o: CaptureOptions, onUnit: (u: TsUnit) => void, onEnd: (why: string, producedUnits: boolean) => void): CaptureRun {
  const child = Bun.spawn([CONTAINER_BIN(), "exec", "--user", "agent", machine, "sh", "-c", captureCommand(size, o)], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const demux = new TsDemuxer(o.origin);
  let stopped = false;
  let produced = false;
  let said = "";
  void (async () => { try { for await (const chunk of child.stderr) { said = (said + new TextDecoder().decode(chunk)).slice(-400); } } catch { /* gone */ } })();
  void (async () => {
    try {
      for await (const chunk of child.stdout) {
        if (stopped) break;
        for (const u of demux.push(chunk)) { produced = true; onUnit(u); }
      }
    } catch { /* the machine went away */ }
    if (!stopped) onEnd(said.trim(), produced);
  })();
  return { async stop() { stopped = true; child.kill(); await child.exited.catch(() => undefined); } };
}

export interface CaptureEvents {
  send(frame: Uint8Array): void;
  /** The sound is not available in this machine (no sound server in the image): the viewer is told once. */
  soundUnavailable(): void;
  /** The capture ended for good (the machine is gone, or ffmpeg keeps dying): the viewer is told. */
  gone(why: string): void;
  /** A new run began at a new size or after a failure: the page starts its decoder fresh. */
  restarted?(): void;
}

type Spawn = typeof startCaptureRun;
const MAX_FAILURES = 3;
const FAILURE_WINDOW_MS = 30_000;
/** The capture grabs a constant 30 pictures a second even from a still page, so this long with none from a run that is alive means the run is stuck (BROWSER-23). */
export const STALL_MS = 5000;

/**
 * One viewer's capture: owns the ffmpeg run and the feed. A new pane size restarts the run (a fresh run opens with a key frame). If the machine has no sound
 * server the run is started again with the picture alone and sound is reported unavailable. A run that dies after working is restarted, up to three times in 30 s.
 */
export class BrowserCapture {
  private run: CaptureRun | null = null;
  private runId = 0;
  private size: CaptureSize;
  private audio = true; // false once the machine has shown it has no sound server
  private soundWanted = false;
  private soundRun: CaptureRun | null = null;
  private soundRunId = 0;
  private soundFailures: number[] = [];
  private readonly origin = new TsOrigin();
  private stopped = false;
  private failures: number[] = [];
  private lastUnitAt = 0;
  private gotUnit = false;
  private stallStreak = 0;
  private explicit = false;
  private watchdog: ReturnType<typeof setInterval> | null = null;
  readonly feed: CaptureFeed;
  /** Called once when the viewer leaves (explicit stop), so the owner can forget this capture. */
  onStop?: () => void;

  constructor(private readonly machine: string, size: CaptureSize, private readonly events: CaptureEvents, private readonly spawn: Spawn = startCaptureRun, private readonly now: () => number = Date.now) {
    this.size = size;
    this.feed = new CaptureFeed({ send: (f) => events.send(f), now });
  }

  start(): void { this.launch(); this.watchdog = setInterval(() => this.checkStall(), 1000); (this.watchdog as { unref?: () => void }).unref?.(); }

  /** A run that is alive but has made no picture for STALL_MS is stopped and counted as a failure, so the page gets a restart (or, after three, a sentence). */
  checkStall(): void {
    if (this.stopped || this.run === null || this.now() - this.lastUnitAt < (this.gotUnit ? STALL_MS : STALL_MS * 3)) return;
    const old = this.run; this.run = null; this.runId += 1;
    void old.stop().catch(() => undefined);
    this.stallStreak += 1;
    if (this.stallStreak > 2) { this.failures.push(this.now(), this.now(), this.now(), this.now()); } // three restarts in a row made no picture: give up with a sentence
    this.failed("the picture stopped");
  }

  /** Sound has its own ffmpeg, started only while a viewer has it on (a muted viewer costs nothing and never delays a picture). */
  setSound(on: boolean): boolean {
    this.soundWanted = on;
    this.feed.setSound(on && this.audio);
    if (on && this.audio && !this.stopped) this.launchSound(); else this.stopSound();
    return this.audio;
  }
  get soundAvailable(): boolean { return this.audio; }
  get currentSize(): CaptureSize { return this.size; }

  resize(cssWidth: number, cssHeight: number): void { const view = viewportFor(cssWidth, cssHeight); this.setSize(captureSize(view.width, view.height)); }
  report(elapsedMs: number): CaptureReport { return this.feed.report(elapsedMs); }

  setSize(size: CaptureSize): void {
    if (size.width === this.size.width && size.height === this.size.height) return;
    this.size = size;
    if (this.stopped) return;
    void this.run?.stop();
    this.feed.restarted();
    this.events.restarted?.();
    this.launch();
  }

  private launch(): void {
    const id = ++this.runId;
    this.lastUnitAt = this.now(); this.gotUnit = false;
    this.run = this.spawn(this.machine, this.size, { audio: false, origin: this.origin }, (u) => { if (id === this.runId && !this.stopped) { this.lastUnitAt = this.now(); this.gotUnit = true; this.stallStreak = 0; this.feed.unit(u); } }, (why, produced) => { if (id === this.runId) this.ended(why, produced); });
  }

  private launchSound(): void {
    if (this.soundRun !== null) return;
    const id = ++this.soundRunId;
    this.soundRun = this.spawn(this.machine, this.size, { audio: true, origin: this.origin }, (u) => { if (id === this.soundRunId && !this.stopped) this.feed.unit(u); }, (_why, produced) => {
      if (id !== this.soundRunId || this.stopped) return;
      this.soundRun = null;
      const at = this.now();
      this.soundFailures = this.soundFailures.filter((t) => at - t < FAILURE_WINDOW_MS);
      this.soundFailures.push(at);
      if (!produced || this.soundFailures.length > MAX_FAILURES) { // never made a unit (most likely no sound server in the image) or keeps dying: sound is unavailable, the picture goes on
        this.audio = false; this.feed.setSound(false); this.events.soundUnavailable();
        return;
      }
      if (this.soundWanted) this.launchSound();
    });
  }
  private stopSound(): void { this.soundRunId += 1; const run = this.soundRun; this.soundRun = null; void run?.stop().catch(() => undefined); }

  private ended(why: string, _produced: boolean): void {
    if (this.stopped) return;
    this.failed(why);
  }

  private failed(why: string): void {
    const at = this.now();
    this.failures = this.failures.filter((t) => at - t < FAILURE_WINDOW_MS);
    this.failures.push(at);
    if (this.failures.length > MAX_FAILURES) {
      this.stopped = true; this.clearWatchdog();
      this.events.gone(`The picture of this browser stopped (${why === "" ? "the capture program stopped" : why}). Close this session and start a new one.`.slice(0, 200));
      return;
    }
    this.feed.restarted(); this.events.restarted?.(); this.launch();
  }
  /** The screen is reported dead: stop grabbing, but keep the viewer's capture so it can come back (BROWSER-23). */
  async suspend(): Promise<void> { if (this.stopped) return; this.stopped = true; this.clearWatchdog(); this.runId += 1; this.stopSound(); await this.run?.stop().catch(() => undefined); this.run = null; }
  /** The screen is alive again: start a fresh run for a viewer that has not left. */
  revive(): void {
    if (this.explicit || !this.stopped) return;
    this.stopped = false; this.failures = []; this.stallStreak = 0;
    this.feed.restarted(); this.events.restarted?.(); this.launch();
    if (this.soundWanted && this.audio) this.launchSound();
    this.watchdog = setInterval(() => this.checkStall(), 1000); (this.watchdog as { unref?: () => void }).unref?.();
  }
  private clearWatchdog(): void { if (this.watchdog !== null) clearInterval(this.watchdog); this.watchdog = null; }

  async stop(): Promise<void> { this.explicit = true; this.onStop?.(); this.stopped = true; this.clearWatchdog(); this.runId += 1; this.stopSound(); await this.run?.stop().catch(() => undefined); this.run = null; }
}
