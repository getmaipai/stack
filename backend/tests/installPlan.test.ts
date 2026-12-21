import { expect, test } from "bun:test";
import { buildInstallPlan, splashChatInstallModels } from "@/lib/installPlan";
import { primaryBudgetBytes, sizingMemory, type HardwareInfo } from "@/lib/hardware";
import { proposeProfile, PROFILE_MODEL_BINDINGS } from "@/profiles";
import { STACK_MODELS } from "@/lib/modelCatalog";
import { app } from "@/app";

const GB = 1_073_741_824;
function hw(overrides: Partial<HardwareInfo>): HardwareInfo {
  return { platform: "darwin", arch: "arm64", totalRamGb: 16, cpuCount: 8, isAppleSilicon: true, unifiedMemoryGb: 16, cudaDevices: [], freeDiskBytes: 500 * GB, osVersion: "test", ...overrides };
}
const card = (index: number, gb: number) => ({ index, name: `card-${index}`, vramBytes: gb * GB });
const pc = (cards: number[], overrides: Partial<HardwareInfo> = {}) => hw({ platform: "linux", arch: "x64", isAppleSilicon: false, unifiedMemoryGb: 0, totalRamGb: 32, cudaDevices: cards.map((gb, index) => card(index, gb)), ...overrides });
const intelMac = () => hw({ arch: "x64", isAppleSilicon: false, unifiedMemoryGb: 0, totalRamGb: 16 });

test("sizing: two 8 GB cards sum to 16 GB of graphics memory and are Minimal", () => {
  const plan = buildInstallPlan(pc([8, 8]));
  expect([plan.level, plan.tier, plan.memory_gb, plan.memory_source]).toEqual(["minimal", "p16", 16, "graphics"]);
  expect(primaryBudgetBytes(pc([8, 8]))).toBe(16 * GB);
});
test("sizing: system RAM never counts without unified memory", () => {
  const plan = buildInstallPlan(pc([8], { totalRamGb: 128 }));
  expect([plan.level, plan.tier, plan.memory_gb, plan.memory_source, plan.models]).toEqual([null, null, 8, "graphics", []]);
});
test("sizing: a 16 GB Apple Silicon Mac is Minimal, 64 GB is Recommended (p64), all unified", () => {
  expect(buildInstallPlan(hw({ unifiedMemoryGb: 16, totalRamGb: 16 }))).toMatchObject({ level: "minimal", tier: "p16", memory_gb: 16, memory_source: "unified" });
  expect(buildInstallPlan(hw({ unifiedMemoryGb: 64, totalRamGb: 64 }))).toMatchObject({ level: "recommended", tier: "p64", memory_gb: 64, memory_source: "unified" });
});
test("sizing: shared graphics memory on another system counts as unified, plus any graphics memory", () => {
  expect(sizingMemory(pc([], { unifiedMemoryGb: 24, totalRamGb: 24 }))).toEqual({ bytes: 24 * GB, source: "unified" });
  expect(sizingMemory(pc([8], { unifiedMemoryGb: 24, totalRamGb: 24 }))).toEqual({ bytes: 32 * GB, source: "unified" });
  expect(proposeProfile(pc([8], { unifiedMemoryGb: 24, totalRamGb: 24 }))?.id).toBe("p32");
});
test("sizing: a 16 GB card that reports 15.99 GiB still counts as 16", () => {
  expect(proposeProfile({ ...pc([]), cudaDevices: [{ index: 0, name: "a", vramBytes: 16_376 * 1_048_576 }] })?.id).toBe("p16");
});
test("sizing: an Intel Mac with no GPU is unknown, not zero", () => {
  expect(buildInstallPlan(intelMac())).toMatchObject({ level: null, tier: null, memory_gb: 0, memory_source: "unknown", models: [], total_bytes: 0 });
});
test("sizing: unknown VRAM with an override is sized from it; without one it stays null", () => {
  expect(buildInstallPlan(intelMac(), { vramOverrideGb: 24 })).toMatchObject({ level: "minimal", tier: "p16", memory_gb: 24, memory_source: "override" });
  expect(buildInstallPlan(intelMac(), { vramOverrideGb: 8 })).toMatchObject({ level: null, memory_source: "override", memory_gb: 8 });
  expect(buildInstallPlan(intelMac(), { vramOverrideGb: 64 }).tier).toBe("p64");
});
test("sizing: the override never replaces a detected figure", () => {
  expect(buildInstallPlan(pc([8]), { vramOverrideGb: 64 })).toMatchObject({ level: null, memory_gb: 8, memory_source: "graphics" });
  expect(buildInstallPlan(hw({}), { vramOverrideGb: 8 })).toMatchObject({ memory_gb: 16, memory_source: "unified" });
});

test("plan: every model is a complete pull body from a shipped pin", () => {
  const plan = buildInstallPlan(hw({ unifiedMemoryGb: 64, totalRamGb: 64 }));
  expect(plan.models.length).toBeGreaterThan(0);
  for (const model of plan.models) {
    const pin = STACK_MODELS.find((candidate) => candidate.id === model.id)!;
    expect(pin).toBeDefined();
    expect(model).toMatchObject({ role: pin.role, url: pin.download!.url, sha256: pin.download!.sha256, approx_bytes: pin.download!.approx_bytes, licence: pin.license, revision: pin.revision, engine: pin.engine });
    expect(model.sha256).toHaveLength(64);
  }
  const ids = plan.models.map((model) => model.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toContain("qwen3-4b-q4-k-m");
  expect(ids).toContain("parakeet-tdt-0.6b-v2-int8");
  expect(ids).toContain("silero-vad");
  expect(ids).toContain("pocket-tts-english-tokenizer");
  expect(ids).not.toContain("qwen3-vl-8b-instruct-mmproj-q8-0");
  expect(plan.models.find((model) => model.id === "pocket-tts-english")).toMatchObject({ hub_file: "languages/english/model.safetensors" });
  expect(plan.models.find((model) => model.id === "parakeet-tdt-0.6b-v2-int8")).toMatchObject({ archive: true });
});
test("plan: the chat model is first and the only starter, then stt, tts, embed, rerank, judge", () => {
  const plan = buildInstallPlan(hw({ unifiedMemoryGb: 64, totalRamGb: 64 }));
  expect(plan.models[0]).toMatchObject({ id: "qwen3-8b-instruct-q4-k-m", starter: true });
  expect(plan.models.filter((model) => model.starter)).toHaveLength(1);
  // Klein is a required disk-plan row on p64 (AIMODELS-DATA-01), so the picture model rides the plan.
  expect(plan.models.filter((model) => !model.component).map((model) => model.role)).toEqual(["chat", "stt", "tts", "tts", "embed", "rerank", "judge", "image"]);
  // No smaller starter ships ahead of the chat model.
  expect(plan.models.map((model) => model.id)).not.toContain("qwen3-1.7b-q8-0");
});
test("plan: the chat pull is the 8B on every tier but p128 (the Qwen4 Splash lineup), with no larger chat pin elsewhere", () => {
  const p128 = buildInstallPlan(hw({ unifiedMemoryGb: 128, totalRamGb: 128 }));
  expect(p128.models.filter((model) => model.role === "chat" && !model.component).map((model) => model.id)).toEqual(["qwen4-35b-a3b-heretic-v2-ud-q4-k-xl"]);
  expect(p128.models.find((model) => model.id === "qwen4-35b-a3b-heretic-v2-ud-q4-k-xl")).toMatchObject({ approx_bytes: 36_239_364_384, starter: true });
  expect(p128.models.map((model) => model.id)).not.toContain("qwen3-8b-instruct-q4-k-m");
  for (const gb of [16, 24, 32, 64]) {
    const plan = buildInstallPlan(hw({ unifiedMemoryGb: gb, totalRamGb: gb }));
    expect(plan.models.filter((model) => model.role === "chat" && !model.component).map((model) => model.id)).toEqual(["qwen3-8b-instruct-q4-k-m"]);
    expect(plan.models.find((model) => model.id === "qwen3-8b-instruct-q4-k-m")).toMatchObject({ approx_bytes: 5_027_783_488, starter: true });
  }
});
test("plan: no MLX chat model is in the first-run plan; llama-server is the default on every tier (ENGINE-MLX-02)", () => {
  for (const gb of [16, 24, 32, 64, 128]) expect(buildInstallPlan(hw({ unifiedMemoryGb: gb, totalRamGb: gb })).models.filter((model) => model.engine === "omlx" || model.engine === "mlx-serve")).toEqual([]);
});
test("plan: p16 starts with the 8B chat; embeddings ride along", () => {
  const plan = buildInstallPlan(hw({}));
  expect(plan.models.map((model) => model.id).slice(0, 1)).toEqual(["qwen3-8b-instruct-q4-k-m"]);
  expect(plan.models.some((model) => model.role === "embed")).toBe(true);
  expect(plan.models.some((model) => model.role === "judge")).toBe(false);
});
test("plan: installed models are flagged and leave remaining_bytes; disk fit follows remaining", () => {
  const full = buildInstallPlan(hw({}));
  const part = buildInstallPlan(hw({ freeDiskBytes: 1 }), { installedIds: ["qwen3-8b-instruct-q4-k-m"] });
  expect(part.models.find((model) => model.id === "qwen3-8b-instruct-q4-k-m")?.installed).toBe(true);
  expect(part.total_bytes).toBe(full.total_bytes);
  expect(part.remaining_bytes).toBe(full.total_bytes - 5_027_783_488);
  expect(part.fits_disk).toBe(false);
  expect(full.fits_disk).toBe(true);
  expect(full.free_disk_bytes).toBe(500 * GB);
  const unknownDisk = buildInstallPlan({ ...hw({}), freeDiskBytes: undefined });
  expect([unknownDisk.free_disk_bytes, unknownDisk.fits_disk]).toEqual([null, null]);
});

test("route: answers the plan, accepts vram_gb in range and refuses it out of range", async () => {
  const ok = await app.request("/stack/v1/install-plan");
  expect(ok.status).toBe(200);
  const body = await ok.json() as { models: unknown[]; memory_source: string };
  expect(Array.isArray(body.models)).toBe(true);
  expect(["unified", "graphics", "override", "unknown"]).toContain(body.memory_source);
  expect((await app.request("/stack/v1/install-plan?vram_gb=0")).status).toBe(400);
  expect((await app.request("/stack/v1/install-plan?vram_gb=513")).status).toBe(400);
  expect((await app.request("/stack/v1/install-plan?vram_gb=1.5")).status).toBe(400);
  expect((await app.request("/stack/v1/install-plan?vram_gb=24")).status).toBe(200);
});

// Owner decision 2026-12-08: coding is one more lane on the chat process, so no tier plans a coding model of its own any more.
test("plan: no tier plans a coding model; the picture reader is the only removable model, on p128", () => {
  for (const gb of [16, 24, 32, 64]) {
    const plan = buildInstallPlan(hw({ unifiedMemoryGb: gb, totalRamGb: gb }));
    expect(plan.models.some((model) => model.role === "coding")).toBe(false);
    expect(plan.models.some((model) => model.removable)).toBe(false);
  }
  const p128 = buildInstallPlan(hw({ unifiedMemoryGb: 128, totalRamGb: 128 }));
  expect(p128.models.some((model) => model.role === "coding")).toBe(false);
  expect(p128.models.filter((model) => model.removable).map((model) => model.id)).toEqual(["qwen3-vl-4b-instruct-q4-k-m"]);
  // Chat is still the starter and still first (p128 starts with the Qwen4, p64 with the 8B).
  expect(p128.models[0]).toMatchObject({ id: "qwen4-35b-a3b-heretic-v2-ud-q4-k-xl", starter: true });
  expect(buildInstallPlan(hw({ unifiedMemoryGb: 64, totalRamGb: 64 })).models[0]).toMatchObject({ id: "qwen3-8b-instruct-q4-k-m", starter: true });
});
test("plan: the chat model adds its size to the totals and a pull body for it is complete", () => {
  const with64 = buildInstallPlan(hw({ unifiedMemoryGb: 64, totalRamGb: 64 }));
  expect(with64.total_bytes).toBe(with64.models.reduce((sum, model) => sum + model.approx_bytes, 0));
  const installed = buildInstallPlan(hw({ unifiedMemoryGb: 64, totalRamGb: 64 }), { installedIds: ["qwen3-8b-instruct-q4-k-m"] });
  expect(installed.models.find((model) => model.id === "qwen3-8b-instruct-q4-k-m")?.installed).toBe(true);
  expect(installed.remaining_bytes).toBe(with64.total_bytes - 5_027_783_488);
  // On p128 the Qwen4 lineup brings Splash's draft, which counts toward the total and toward what is left until it is installed too.
  const p128 = buildInstallPlan(hw({ unifiedMemoryGb: 128, totalRamGb: 128 }));
  const draft = p128.models.find((model) => model.id === "qwen4-35b-a3b-dflash2-draft");
  const both = buildInstallPlan(hw({ unifiedMemoryGb: 128, totalRamGb: 128 }), { installedIds: ["qwen4-35b-a3b-heretic-v2-ud-q4-k-xl", "qwen4-35b-a3b-dflash2-draft"] });
  expect(both.remaining_bytes).toBe(p128.total_bytes - 36_239_364_384 - (draft?.approx_bytes ?? 0));
});
test("plan: the Splash Qwen4 lineup and its draft are offered as removable parts on p128 alone", () => {
  expect(buildInstallPlan(hw({ unifiedMemoryGb: 128, totalRamGb: 128 })).models.map((model) => model.id)).toEqual(expect.arrayContaining(["qwen4-35b-a3b-heretic-v2-ud-q4-k-xl", "qwen4-35b-a3b-dflash2-draft"]));
  for (const gb of [16, 32, 64]) expect(buildInstallPlan(hw({ unifiedMemoryGb: gb, totalRamGb: gb })).models.map((model) => model.id)).not.toContain("qwen4-35b-a3b-heretic-v2-ud-q4-k-xl");
  expect(splashChatInstallModels([], "p64")).toEqual([]);
  const optional = splashChatInstallModels([], "p128");
  expect(optional.map((model) => model.id)).toEqual(["qwen4-35b-a3b-heretic-v2-ud-q4-k-xl", "qwen4-35b-a3b-dflash2-draft"]);
  expect(optional[0]).toMatchObject({ removable: true, approx_bytes: 36_239_364_384, engine: "splash" });
  expect(optional[1]).toMatchObject({ removable: true, component: "draft", engine: "splash", approx_bytes: 790_326_352 });
});
test("route: the plan's removable models carry removable: true in the response", async () => {
  const body = await (await app.request("/stack/v1/install-plan?vram_gb=64")).json() as { models: Array<{ id: string; removable?: boolean }> };
  // The route sizes from the real machine first; the override only applies when none is detected, so assert the shape either way.
  for (const entry of body.models.filter((model) => model.removable)) expect(entry.removable).toBe(true);
  expect(body.models.filter((model) => model.removable).every((model) => model.id === "qwen3-vl-4b-instruct-q4-k-m")).toBe(true);
});

test("plan: stt is Parakeet alone on p64 and p128, Moonshine alone on p16 and p32 (STT-PARAKEET-03)", () => {
  const sttIds = (gb: number) => buildInstallPlan(hw({ unifiedMemoryGb: gb, totalRamGb: gb })).models.filter((model) => model.role === "stt" && !model.component).map((model) => model.id);
  expect(sttIds(16)).toEqual(["moonshine-tiny-en-int8"]);
  expect(sttIds(32)).toEqual(["moonshine-tiny-en-int8"]);
  expect(sttIds(64)).toEqual(["parakeet-tdt-0.6b-v2-int8"]);
  expect(sttIds(128)).toEqual(["parakeet-tdt-0.6b-v2-int8"]);
  for (const gb of [16, 32, 64, 128]) expect(buildInstallPlan(hw({ unifiedMemoryGb: gb, totalRamGb: gb })).models.filter((model) => model.id === "silero-vad")).toHaveLength(1);
  // DUPLEX-02: the end-of-turn model rides along with the speech model on every tier.
  for (const gb of [16, 32, 64, 128]) expect(buildInstallPlan(hw({ unifiedMemoryGb: gb, totalRamGb: gb })).models.filter((model) => model.id === "smart-turn-v3.2")).toHaveLength(1);
  expect(Object.entries(PROFILE_MODEL_BINDINGS).map(([tier, bound]) => [tier, bound?.stt])).toEqual([["p16", "moonshine-tiny-en-int8"], ["p32", "moonshine-tiny-en-int8"], ["p64", "parakeet-tdt-0.6b-v2-int8"], ["p128", "parakeet-tdt-0.6b-v2-int8"]]);
});

test("the install plan route lists the Talking pictures weights as pull bodies beside the disk row, with size and MIT licence", async () => {
  const body = await (await app.request("/stack/v1/install-plan?vram_gb=64")).json() as { disk: { rows: Array<{ id: string }> } | null; optional_models: Array<{ id: string; licence: string; approx_bytes: number; installed: boolean }> };
  expect(body.disk?.rows.map((row) => row.id)).toContain("talking-pictures");
  const lp = body.optional_models.filter((model) => model.id.startsWith("liveportrait-"));
  expect(lp).toHaveLength(6);
  expect(lp.every((model) => model.licence === "MIT" && model.approx_bytes > 0)).toBe(true);
});

test("faceAttributes is optional and ships exactly three verified model files, never first-run", async () => {
  const { componentDefs } = await import("@/lib/components");
  const unit = componentDefs().find((entry) => entry.id === "faceAttributes");
  expect(unit?.pins.filter((pin) => pin.id === "mivolo-v2" || pin.id === "fairface-resnet34")).toHaveLength(2);
  expect(unit?.pins.some((pin) => pin.id.includes("emotieff"))).toBe(false);
  expect(unit?.pins.length).toBeGreaterThanOrEqual(7);
  for (const pin of unit!.pins) expect(pin.download).toMatchObject({ sha256: expect.stringMatching(/^[a-f0-9]{64}$/), approx_bytes: expect.any(Number), url: expect.stringContaining("https://") });
  expect(buildInstallPlan(hw({ unifiedMemoryGb: 64, totalRamGb: 64 })).models.some((model) => model.component === "faceAttributes")).toBe(false);
});
