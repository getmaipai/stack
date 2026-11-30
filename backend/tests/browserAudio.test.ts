// BROWSER-14: hosted browser audio. The machine's sound server, the Opus frame on the viewer socket (a marker byte, the time, the packet) and the viewer's sound switch.
// The capture itself is one ffmpeg with the picture (tests/browserCapture.test.ts).
import { describe, expect, test } from "bun:test";
import { AUDIO_MARKER, audioFrame, isAudioFrame } from "@/lib/browserAudio";
import { chromiumCommand } from "@/lib/browserDriver";
import { parseInput } from "@/routes/browserStream";

describe("audio frames", () => {
  test("a frame is the marker, the capture time in milliseconds, then the Opus packet", () => {
    const frame = audioFrame(1_700_000_123_456, new Uint8Array([7, 8]));
    expect(frame[0]).toBe(AUDIO_MARKER);
    expect(new DataView(frame.buffer).getFloat64(1)).toBe(1_700_000_123_456);
    expect([...frame.slice(9)]).toEqual([7, 8]);
    expect(isAudioFrame(frame)).toBe(true);
    expect(isAudioFrame(new Uint8Array([0xff, 0xd8, 0xff]))).toBe(false);
  });
});

describe("machine command", () => {
  test("Chromium starts with a sound server and a null sink, and may autoplay", () => {
    const command = chromiumCommand("192.0.2.1:8118");
    expect(command).toContain("pipewire-pulse");
    expect(command).toContain("module-null-sink");
    expect(command).toContain("--autoplay-policy=no-user-gesture-required");
  });
});

describe("the viewer asks for sound", () => {
  test("audio on and off parse; anything else is dropped", () => {
    expect(parseInput('{"t":"audio","on":true}')?.audio).toBe(true);
    expect(parseInput('{"t":"audio","on":false}')?.audio).toBe(false);
    expect(parseInput('{"t":"audio","on":"yes"}')).toBeNull();
  });
});
