// BROWSER-14: hosted browser audio. The sound is captured inside the machine only while a viewer has it switched on,
// encoded as Opus, and sent on the viewer socket as small binary frames that start with a marker byte (pictures start with JPEG's 0xFF).
import { describe, expect, test } from "bun:test";
import { AUDIO_MARKER, OggOpusPackets, audioCaptureCommand, audioFrame, isAudioFrame } from "@/lib/browserAudio";
import { chromiumCommand } from "@/lib/browserDriver";
import { parseInput } from "@/routes/browserStream";

/** One Ogg page holding whole packets (each under 255 bytes), as opusenc writes them. */
function page(packets: Uint8Array[], opts: { continued?: boolean; lastIncomplete?: boolean } = {}): Uint8Array {
  const lacing: number[] = [];
  packets.forEach((packet, index) => {
    let left = packet.length;
    while (left >= 255) { lacing.push(255); left -= 255; }
    if (!(opts.lastIncomplete && index === packets.length - 1)) lacing.push(left);
  });
  const header = new Uint8Array(27 + lacing.length);
  header.set([0x4f, 0x67, 0x67, 0x53, 0, opts.continued ? 1 : 0]);
  header[26] = lacing.length;
  header.set(lacing, 27);
  const body = new Uint8Array(packets.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const packet of packets) { body.set(packet, at); at += packet.length; }
  return new Uint8Array([...header, ...body]);
}
const head = new Uint8Array([...new TextEncoder().encode("OpusHead"), 1, 2, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0]);
const tags = new Uint8Array([...new TextEncoder().encode("OpusTags"), 0, 0, 0, 0, 0, 0, 0, 0]);

describe("OggOpusPackets", () => {
  test("skips the two header packets and yields each audio packet in order", () => {
    const parser = new OggOpusPackets();
    expect(parser.push(page([head]))).toEqual([]);
    expect(parser.push(page([tags]))).toEqual([]);
    const out = parser.push(page([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])]));
    expect(out.map((p) => [...p])).toEqual([[1, 2, 3], [4, 5]]);
  });
  test("keeps a partial page until the rest arrives", () => {
    const parser = new OggOpusPackets();
    parser.push(page([head])); parser.push(page([tags]));
    const whole = page([new Uint8Array([9, 9, 9, 9])]);
    expect(parser.push(whole.slice(0, 20))).toEqual([]);
    expect(parser.push(whole.slice(20)).map((p) => [...p])).toEqual([[9, 9, 9, 9]]);
  });
  test("joins a packet of 255 bytes or more that spans two pages", () => {
    const parser = new OggOpusPackets();
    parser.push(page([head])); parser.push(page([tags]));
    const big = new Uint8Array(300).fill(7);
    expect(parser.push(page([big.slice(0, 255)], { lastIncomplete: true }))).toEqual([]);
    const out = parser.push(page([big.slice(255)], { continued: true }));
    expect(out).toHaveLength(1);
    expect(out[0]!.length).toBe(300);
  });
  test("drops garbage before a page and never throws", () => {
    const parser = new OggOpusPackets();
    parser.push(page([head])); parser.push(page([tags]));
    const out = parser.push(new Uint8Array([...new Uint8Array([0, 1, 2]), ...page([new Uint8Array([5])])]));
    expect(out.map((p) => [...p])).toEqual([[5]]);
  });
});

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

describe("capture and machine commands", () => {
  test("capture reads the machine's own sink and encodes 20 ms Opus frames to stdout", () => {
    const command = audioCaptureCommand();
    expect(command).toContain("parec");
    expect(command).toContain("opusenc");
    expect(command).toContain("--framesize 20");
    expect(command).toContain("XDG_RUNTIME_DIR");
  });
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
