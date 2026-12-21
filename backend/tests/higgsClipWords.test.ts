// Higgs cannot speak a clip without its words: a voice saved without them has the Stack read them with its speech-to-text role.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "@/app";
import { __resetHealthForTests } from "@/lib/health";
import { clearModelsForTests, upsertModel } from "@/lib/modelStore";
import { HIGGS3_ENGINE, STACK_MODELS } from "@/lib/modelCatalog";
import { resetSupervisorForTests, scriptedProcess, scriptedSpeechLog, setMachineTier, setSupervisorFactoryForTests } from "@/lib/supervisor";
import { ENV_READY_MARKER } from "@/lib/uvEnvironment";
import { __setClipConvertForTests, __setClipFetchForTests } from "@/speech/clipWords";
import { higgs3Proof, higgs3Python, higgs3Root } from "@/speech/higgs3";
import { clearTtsEngineFailures } from "@/speech/ttsEngines";
import { __resetSettingsForTests, applyPendingSettings, updateSettings } from "@/settings";

const verified = { source: "catalog" as const, provenance: { repo: "example/repo" }, revision: "r", sha256: "c".repeat(64), licence: "MIT", verifiedAt: new Date().toISOString(), modelPath: "/tmp/never/x" };
const CLIP = "http://127.0.0.1:8787/api/voice/cloned/voice-abc123def456/file";
let fetches = 0;
let converted = 0;
beforeEach(() => {
  converted = 0; __setClipConvertForTests(async (bytes) => { converted += 1; return bytes; });
  __resetHealthForTests(); __resetSettingsForTests(); clearModelsForTests(); clearTtsEngineFailures(); setMachineTier("p128");
  setSupervisorFactoryForTests(async (role) => scriptedProcess(role)); scriptedSpeechLog.length = 0; fetches = 0;
  __setClipFetchForTests(async () => { fetches += 1; return new TextEncoder().encode("RIFF synthetic clip"); });
  const root = higgs3Root();
  mkdirSync(join(root, "venv", "bin"), { recursive: true });
  writeFileSync(higgs3Python(), "#!/bin/sh\n"); chmodSync(higgs3Python(), 0o755);
  mkdirSync(join(higgs3Proof(), ".."), { recursive: true }); writeFileSync(higgs3Proof(), "# proof\n");
  writeFileSync(join(root, ENV_READY_MARKER), "ok");
  for (const pin of STACK_MODELS.filter((model) => model.engine === HIGGS3_ENGINE)) upsertModel({ id: pin.id, roles: ["tts"], ...verified, engineRequirements: { engine: pin.engine, ...(pin.component ? { component: pin.component } : {}) } });
  upsertModel({ id: "scripted-stt", roles: ["stt"], ...verified, engineRequirements: { engine: "scripted" } });
  updateSettings({ "stack.voice.engine": "higgs-v3" }); applyPendingSettings();
});
afterEach(() => {
  __setClipFetchForTests(null); __setClipConvertForTests(null); setSupervisorFactoryForTests(null); resetSupervisorForTests(); clearModelsForTests(); __resetSettingsForTests(); clearTtsEngineFailures(); setMachineTier(undefined);
  rmSync(higgs3Root(), { recursive: true, force: true });
});
async function speak(fields: Record<string, string>): Promise<number> {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const response = await app.request("/v1/audio/speech", { method: "POST", body: form });
  if (response.status === 200) await response.arrayBuffer();
  return response.status;
}

test("a clip sent without words reaches Higgs with the words the Stack read, once per recording", async () => {
  expect(await speak({ text: "Hello.", voice_url: CLIP })).toBe(200);
  expect(scriptedSpeechLog.at(-1)).toMatchObject({ voice_url: CLIP, voice_text: "Clover, the kitchen light is on." });
  expect(await speak({ text: "Again.", voice_url: CLIP })).toBe(200);
  expect(scriptedSpeechLog.at(-1)!.voice_text).toBe("Clover, the kitchen light is on.");
});

test("a recording the recognizer cannot read as it is gets converted first", async () => {
  expect(await speak({ text: "Hello.", voice_url: CLIP })).toBe(200);
  expect(converted).toBe(1);
});

test("words that came with the request are used as they are and the clip is not read", async () => {
  expect(await speak({ text: "Hello.", voice_url: CLIP, voice_text: "The saved words." })).toBe(200);
  expect(scriptedSpeechLog.at(-1)!.voice_text).toBe("The saved words.");
  expect(fetches).toBe(0);
});
