// BROWSER-14: hosted browser audio. A machine runs its own sound server (PipeWire, pulse protocol) with a null sink, so Chromium always has somewhere to play.
// Nothing is captured until a viewer switches sound on: then one capture (parec into opusenc) runs inside the machine and stops again
// when the viewer switches it off or leaves, so a muted session costs nothing beyond the idle sound server.
// Opus packets leave as binary viewer-socket frames: marker byte, capture time (ms, float64), the packet. Pictures start with JPEG's 0xFF.

export const AUDIO_MARKER = 0x41;
/** How long before a packet reaches this process its sound happened: the 20 ms capture buffer plus Opus's 20 ms frame. Subtracted so audio and video stamps mean the same moment. */
export const AUDIO_PIPELINE_MS = 40;
export const AUDIO_SINK = "maipai";
/** Where the machine's sound server keeps its socket; the agent user can write here and nothing else sees it. */
export const AUDIO_RUNTIME_DIR = "/tmp/run";

import { OffsetFilter } from "@/lib/captureClock";

const CONTAINER_BIN = (): string => process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";

/**
 * The shell fragment that starts the sound server before Chromium: Alpine 3.22 has no pulseaudio package, so it is PipeWire with its
 * pulse protocol, one null sink named `maipai` as the default output. Everything is quiet and optional: if a step fails Chromium still starts, silent.
 */
export const soundServerCommand = (): string =>
  `mkdir -p ${AUDIO_RUNTIME_DIR} && chmod 700 ${AUDIO_RUNTIME_DIR} && export XDG_RUNTIME_DIR=${AUDIO_RUNTIME_DIR} && `
  + `{ (pipewire >/dev/null 2>&1 &); sleep 0.3; (wireplumber >/dev/null 2>&1 &); (pipewire-pulse >/dev/null 2>&1 &); `
  + `for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -S ${AUDIO_RUNTIME_DIR}/pulse/native ] && break; sleep 0.25; done; `
  + `pactl load-module module-null-sink sink_name=${AUDIO_SINK} >/dev/null 2>&1; pactl set-default-sink ${AUDIO_SINK} >/dev/null 2>&1; true; }`;

/** What `container exec ... sh -c` runs for one capture: 48 kHz stereo from the sink's monitor, 20 ms Opus frames, Ogg on stdout. */
export const audioCaptureCommand = (): string =>
  `export XDG_RUNTIME_DIR=${AUDIO_RUNTIME_DIR}; exec parec -d ${AUDIO_SINK}.monitor --format=s16le --rate=48000 --channels=2 --latency-msec=20 2>/dev/null`
  + ` | opusenc --raw --raw-rate 48000 --raw-chan 2 --raw-bits 16 --bitrate 96 --framesize 20 --hard-cbr --max-delay 20 --quiet - -`;

export function audioFrame(captureMs: number, packet: Uint8Array): Uint8Array {
  const frame = new Uint8Array(9 + packet.length);
  frame[0] = AUDIO_MARKER;
  new DataView(frame.buffer).setFloat64(1, captureMs);
  frame.set(packet, 9);
  return frame;
}
export const isAudioFrame = (bytes: Uint8Array): boolean => bytes.length > 9 && bytes[0] === AUDIO_MARKER;

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => { if (a.length === 0) return b; const out = new Uint8Array(a.length + b.length); out.set(a); out.set(b, a.length); return out; };
const OGGS = [0x4f, 0x67, 0x67, 0x53];

/** Reads an Ogg Opus byte stream and yields the audio packets, skipping the two header packets. Garbage before a page is dropped. */
export class OggOpusPackets {
  private buffer: Uint8Array = new Uint8Array(0);
  private partial: Uint8Array = new Uint8Array(0);
  private skipped = 0;

  push(chunk: Uint8Array): Uint8Array[] {
    this.buffer = concat(this.buffer, chunk);
    const out: Uint8Array[] = [];
    for (;;) {
      const start = this.find();
      if (start < 0) { this.buffer = this.buffer.slice(Math.max(0, this.buffer.length - 3)); return out; }
      if (start > 0) this.buffer = this.buffer.slice(start);
      if (this.buffer.length < 27) return out;
      const segments = this.buffer[26]!;
      if (this.buffer.length < 27 + segments) return out;
      let body = 0;
      for (let i = 0; i < segments; i += 1) body += this.buffer[27 + i]!;
      const total = 27 + segments + body;
      if (this.buffer.length < total) return out;
      if ((this.buffer[5]! & 1) === 0) this.partial = new Uint8Array(0); // not a continuation: a half packet before it was lost
      let at = 27 + segments;
      for (let i = 0; i < segments; i += 1) {
        const size = this.buffer[27 + i]!;
        this.partial = concat(this.partial, this.buffer.slice(at, at + size));
        at += size;
        if (size < 255) {
          const packet = this.partial;
          this.partial = new Uint8Array(0);
          if (this.skipped < 2) this.skipped += 1; else out.push(packet);
        }
      }
      this.buffer = this.buffer.slice(total);
    }
  }

  private find(): number {
    for (let i = 0; i + 3 < this.buffer.length; i += 1) if (OGGS.every((byte, k) => this.buffer[i + k] === byte)) return i;
    return -1;
  }
}

export interface AudioCapture { stop(): Promise<void> }

/**
 * Starts one capture in a machine. Each Opus packet is handed on with its capture time. `onEnd` fires if the capture dies by itself
 * (the machine went away, or the image has no sound tools), so the viewer is told sound is not available.
 */
export function startAudioCapture(machine: string, onPacket: (frame: Uint8Array) => void, onEnd: () => void): AudioCapture {
  const child = Bun.spawn([CONTAINER_BIN(), "exec", "--user", "agent", machine, "sh", "-c", audioCaptureCommand()], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const parser = new OggOpusPackets();
  // Packets come out of the pipe in bursts of four, all read at once, so each is stamped by its count (20 ms apiece) placed on this clock by the quickest read.
  const clock = new OffsetFilter();
  let index = 0;
  let stopped = false;
  void (async () => {
    try { for await (const chunk of child.stdout) { const now = Date.now(); const packets = parser.push(chunk); for (const [k, packet] of packets.entries()) clock.observe((index + k) * 20, now); for (const packet of packets) { if (!stopped) onPacket(audioFrame(clock.map(index * 20) - AUDIO_PIPELINE_MS, packet)); index += 1; } } } catch { /* the machine went away */ }
    if (!stopped) onEnd();
  })();
  return { async stop() { stopped = true; child.kill(); await child.exited.catch(() => undefined); } };
}

