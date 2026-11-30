// BROWSER-14: hosted browser audio. A machine runs its own sound server (PipeWire, pulse protocol) with a null sink, so Chromium always has somewhere to play.
// The sound is captured by the same ffmpeg that grabs the screen (BROWSER-19, lib/browserCapture.ts), from this sink's monitor, so it shares the picture's clock.
// Opus packets leave as binary viewer-socket frames: marker byte, capture time (ms, float64), the packet.

export const AUDIO_MARKER = 0x41;
export const AUDIO_SINK = "maipai";
/** Where the machine's sound server keeps its socket; the agent user can write here and nothing else sees it. */
export const AUDIO_RUNTIME_DIR = "/tmp/run";

/**
 * The shell fragment that starts the sound server before Chromium: Alpine 3.22 has no pulseaudio package, so it is PipeWire with its
 * pulse protocol, one null sink named `maipai` as the default output. Everything is quiet and optional: if a step fails Chromium still starts, silent.
 */
export const soundServerCommand = (): string =>
  `mkdir -p ${AUDIO_RUNTIME_DIR} && chmod 700 ${AUDIO_RUNTIME_DIR} && export XDG_RUNTIME_DIR=${AUDIO_RUNTIME_DIR} && `
  + `{ (pipewire >/dev/null 2>&1 &); sleep 0.3; (wireplumber >/dev/null 2>&1 &); (pipewire-pulse >/dev/null 2>&1 &); `
  + `for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ -S ${AUDIO_RUNTIME_DIR}/pulse/native ] && break; sleep 0.25; done; `
  + `pactl load-module module-null-sink sink_name=${AUDIO_SINK} >/dev/null 2>&1; pactl set-default-sink ${AUDIO_SINK} >/dev/null 2>&1; true; }`;

export function audioFrame(captureMs: number, packet: Uint8Array): Uint8Array {
  const frame = new Uint8Array(9 + packet.length);
  frame[0] = AUDIO_MARKER;
  new DataView(frame.buffer).setFloat64(1, captureMs);
  frame.set(packet, 9);
  return frame;
}
export const isAudioFrame = (bytes: Uint8Array): boolean => bytes.length > 9 && bytes[0] === AUDIO_MARKER;
