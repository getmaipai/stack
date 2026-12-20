import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { MANAGED_RUNTIMES } from "@/lib/engineCatalog";
import { HIGGS3_ENGINE, STACK_MODELS, STACK_STAGED_MODELS, STACK_TTS_HIGGS3_MODELS, higgs3Pack } from "@/lib/modelCatalog";
import { isHiggs3Engine, resolveTtsEngine, takesClipWords, TTS_DEFAULT_BY_TIER, TTS_ENGINE_CHOICES, TTS_ENGINES } from "@/speech/ttsEngines";
import { higgs3Command, higgs3RequirementsFileFor, HIGGS3_RUNTIME_NAME } from "@/speech/higgs3";
import { diskPlanForTier } from "@/lib/diskPlan";

test("Higgs has its own runtime pin and a fully hashed torch requirements file for macOS on arm64 only", () => {
  expect(MANAGED_RUNTIMES.find((runtime) => runtime.name === HIGGS3_RUNTIME_NAME)).toMatchObject({ roles: ["tts"] });
  const file = higgs3RequirementsFileFor("darwin", "arm64")!;
  const text = readFileSync(file, "utf8");
  for (const name of ["torch==2.16.0", "transformers==5.27.1", "torchcodec==1.0.0", "torchaudio=="]) expect(text).toContain(name);
  const entries = text.split("\n").filter((line) => /^[A-Za-z0-9_.-]+==/.test(line));
  expect(entries.length).toBeGreaterThan(30);
  expect(text.match(/--hash=sha256:[0-9a-f]{64}/g)!.length).toBeGreaterThanOrEqual(entries.length);
  expect(higgs3RequirementsFileFor("linux", "arm64")).toBeNull();
});

test("the launch command names the higgs-v3 engine and its hub-cache repo, on loopback", () => {
  const command = higgs3Command("/s.py", 8801, "multimodalart/higgs-audio-v3-tts-4b-transformers");
  expect(command.slice(1)).toEqual(["/s.py", "--host", "127.0.0.1", "--port", "8801", "--engine", "higgs-v3", "--repo", "multimodalart/higgs-audio-v3-tts-4b-transformers"]);
  expect(command[0]).toContain(HIGGS3_RUNTIME_NAME);
});

test("every Higgs file is pinned: one revision per repo, sha256, size, exact URL; the loader code is pinned too", () => {
  const repos = [...new Set(STACK_TTS_HIGGS3_MODELS.map((pin) => pin.repo))].sort();
  expect(repos).toEqual(["bosonai/higgs-audio-v2-tokenizer", "multimodalart/higgs-audio-v3-tts-4b-transformers"]);
  for (const repo of repos) expect(new Set(STACK_TTS_HIGGS3_MODELS.filter((pin) => pin.repo === repo).map((pin) => pin.revision)).size).toBe(1);
  for (const pin of STACK_TTS_HIGGS3_MODELS) {
    expect(pin.engine).toBe(HIGGS3_ENGINE);
    expect(pin.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(pin.download!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(pin.download!.url).toBe(`https://huggingface.co/${pin.repo}/resolve/${pin.revision}/${pin.download!.hub_file}`);
    expect(STACK_MODELS).toContain(pin);
    expect(STACK_STAGED_MODELS).not.toContain(pin);
  }
  const files = STACK_TTS_HIGGS3_MODELS.map((pin) => pin.download!.hub_file);
  expect(files).toContain("modeling_higgs_multimodal_qwen3.py");
  expect(files).toContain("configuration_higgs_multimodal_qwen3.py");
  expect(STACK_TTS_HIGGS3_MODELS.filter((pin) => !pin.component)).toHaveLength(1);
  const components = STACK_TTS_HIGGS3_MODELS.flatMap((pin) => pin.component ? [pin.component] : []);
  expect(new Set(components).size).toBe(components.length);
  expect(higgs3Pack().reduce((n, pin) => n + pin.download!.approx_bytes, 0)).toBeGreaterThan(10e9);
});

test("higgs-v3 is a built engine, a choice by name, never a tier default, and takes the clip's words", () => {
  expect(TTS_ENGINES["higgs-v3"]).toMatchObject({ built: true, runtime: "higgs3", catalogEngine: HIGGS3_ENGINE });
  expect(TTS_ENGINE_CHOICES).toContain("higgs-v3");
  expect(Object.values(TTS_DEFAULT_BY_TIER)).not.toContain("higgs-v3");
  expect(isHiggs3Engine("higgs-v3")).toBe(true);
  expect(isHiggs3Engine("voxcpm2")).toBe(false);
  expect(takesClipWords("higgs-v3") && takesClipWords("voxcpm2")).toBe(true);
  expect(takesClipWords("pocket")).toBe(false);
});

test("a named higgs-v3 that is not installed falls back to Pocket and says how to install it", () => {
  const choice = resolveTtsEngine({ setting: "higgs-v3", tier: "p128", installed: () => false });
  expect(choice.engine).toBe("pocket");
  expect(choice.reason).toContain("not installed");
  expect(resolveTtsEngine({ setting: "higgs-v3", tier: "p128", installed: () => true }).engine).toBe("higgs-v3");
});

test("the disk plan offers one optional Higgs row on a 64 GB or larger computer and none below", () => {
  const rowsFor = (tier: string) => ((diskPlanForTier(tier as never)?.rows ?? []) as Array<{ id: string }>).map((row) => row.id);
  expect(rowsFor("p128")).toContain("voice-higgs-v3");
  expect(rowsFor("p16")).not.toContain("voice-higgs-v3");
});
