import { describe, expect, test } from "bun:test";
import { capSpeech, speechCapSeconds } from "@/lib/speechGuard";
import { dailyResources } from "@/lib/dailyResources";

// 24 kHz mono 16-bit: 48,000 bytes a second, with the engines' placeholder data size.
function header(): Uint8Array {
  const bytes = new Uint8Array(44);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, text: string) => { for (let i = 0; i < 4; i++) bytes[at + i] = text.charCodeAt(i); };
  tag(0, "RIFF"); tag(8, "WAVE"); tag(12, "fmt "); tag(36, "data");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 24_000, true); view.setUint16(34, 16, true); view.setUint32(40, 0x7fffffff, true);
  return bytes;
}
function engine(seconds: number) {
  const state = { cancelled: false, sent: 0 };
  const body = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(header()); },
    pull(c) { if (state.sent >= seconds) return c.close(); state.sent++; c.enqueue(new Uint8Array(48_000)); },
    cancel() { state.cancelled = true; },
  });
  return { body, state };
}
const read = async (body: ReadableStream<Uint8Array>) => (await new Response(body).arrayBuffer()).byteLength;

describe("runaway speech", () => {
  test("cuts a reply that never stops, stops the engine and reports it once", async () => {
    const { body, state } = engine(Number.POSITIVE_INFINITY);
    const caps: number[] = [];
    const cap = speechCapSeconds("Hmm.");
    expect(await read(capSpeech(body, "Hmm.", (s) => caps.push(s)))).toBe(44 + cap * 48_000);
    expect(state.cancelled).toBe(true);
    expect(caps).toEqual([cap]);
  });
  test("passes a normal reply through whole", async () => {
    const caps: number[] = [];
    expect(await read(capSpeech(engine(5).body, "A short and ordinary sentence.", (s) => caps.push(s)))).toBe(44 + 5 * 48_000);
    expect(caps).toEqual([]);
  });
  test("allows longer audio for longer text and for scripts that say more per character", () => {
    expect(speechCapSeconds("a".repeat(600))).toBeGreaterThanOrEqual(90);
    expect(speechCapSeconds("あ".repeat(100))).toBeGreaterThanOrEqual(40);
  });
  test("counts runaways per day", () => {
    const now = new Date(2026, 11, 26, 12);
    const line = JSON.stringify({ event: "tts.runaway", at: now.toISOString() });
    expect(dailyResources([line, line], 1, now)[0]!.speech_runaways).toBe(2);
  });
});
