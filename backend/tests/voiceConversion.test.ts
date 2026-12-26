import { afterEach, beforeEach, expect, test } from "bun:test";
import { app } from "@/app";
import { clearModelsForTests } from "@/lib/modelStore";
import { componentDefs } from "@/lib/components";
import { listVoices } from "@/speech/voiceList";
import { __setVoiceConversionForTests, voiceConversionInstalled } from "@/speech/voiceConversion";
import { resetSupervisorForTests, setSupervisorFactoryForTests, scriptedProcess } from "@/lib/supervisor";
import { __resetSettingsForTests } from "@/settings";

const original = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]);
const converted = new Uint8Array([82, 73, 70, 70, 9, 8, 7, 6]);
const post = (fields: Record<string, string>) => { const form = new FormData(); for (const [k, v] of Object.entries(fields)) form.append(k, v); return app.request("/v1/audio/speech", { method: "POST", body: form }); };
beforeEach(() => { clearModelsForTests(); __resetSettingsForTests(); setSupervisorFactoryForTests(async (role) => scriptedProcess(role)); __setVoiceConversionForTests({ installed: () => true, convert: async () => converted }); });
afterEach(() => { __setVoiceConversionForTests(null); setSupervisorFactoryForTests(null); resetSupervisorForTests(); clearModelsForTests(); __resetSettingsForTests(); });
test("speech conversion fields reach the worker and converted WAV is answered", async () => {
  let args: any;
  __setVoiceConversionForTests({ installed: () => true, convert: async (_audio, opts) => { args = opts; return converted; } });
  const response = await post({ text: "hello", conversion_url: "http://127.0.0.1/voice.pth", conversion_index_url: "http://127.0.0.1/voice.index", conversion_index_rate: "0.7", conversion_protect: "0.2", conversion_pitch: "-4" });
  expect(response.headers.get("x-maipai-conversion")).toBe("applied"); expect(new Uint8Array(await response.arrayBuffer())).toEqual(converted);
  expect(args).toMatchObject({ indexRate: 0.7, protect: 0.2, pitch: -4 });
});
test("conversion failure and missing component fall back without failing speech", async () => {
  __setVoiceConversionForTests({ installed: () => true, convert: async () => { throw new Error("synthetic worker failure"); } });
  let response = await post({ text: "hello", conversion_url: "http://127.0.0.1/voice.pth" }); expect(response.headers.get("x-maipai-conversion")).toBe("failed"); expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(44);
  __setVoiceConversionForTests({ installed: () => false, convert: async () => converted });
  response = await post({ text: "hello", conversion_url: "http://127.0.0.1/voice.pth" }); expect(response.headers.get("x-maipai-conversion")).toBe("unavailable"); expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(44);
});
test("without conversion URL speech retains the original response path", async () => { const response = await post({ text: "hello" }); expect(response.headers.get("x-maipai-conversion")).toBeNull(); expect(response.headers.get("x-maipai-engine")).toBe("stub scripted"); await response.arrayBuffer(); }); // an unread reply holds speech as in flight, pausing later picture jobs
test("voice conversion pack has four pinned files and built-in voices advertise conversion only when installed", () => {
  const pins = componentDefs().find((unit) => unit.id === "voice-conversion")?.pins ?? [];
  expect(pins).toHaveLength(6); expect(pins.every((pin) => pin.download?.sha256.length === 64)).toBe(true);
  expect(listVoices("chatterbox-turbo")[0]?.converts).toBe(true);
  __setVoiceConversionForTests({ installed: () => false, convert: async () => converted }); expect(voiceConversionInstalled()).toBe(false);
});
