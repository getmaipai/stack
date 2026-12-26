// COMPONENTS-01: the component list, install and uninstall, on small units
// with pins whose bytes the suite makes (no network, no model, no engine
// environment build). The real list is checked for shape and for the
// Z-Image-Turbo entry the owner asked for.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "@/app";
import { GatedDownloadError } from "@/lib/download";
import { __resetGatedForTests, listGated } from "@/lib/gatedDownloads";
import { settingValues } from "@/settings";
import { diskPlanForTier, diskTotalsFor } from "@/lib/diskPlan";
import { partDef } from "@/lib/partDefs";
import { DISK_ROW, ComponentError, __setComponentDepsForTests, __setComponentUnitsForTests, __settleComponentInstallsForTests, completeStartedParts, componentDefs, forgetSizes, listComponents, startComponentInstall, uninstallComponent, type EnvDef, type UnitDef } from "@/lib/components";
import { noteComponentUse, __forgetUseForTests } from "@/lib/componentUse";
import { __resetHealthForTests, list as listHealth } from "@/lib/health";
import { runFix } from "@/routes/health";
import { __resetJobsForTests, createJob, getJob } from "@/lib/jobs";
import { clearModelsForTests, getModel, upsertModel, registerCatalogModel, type CatalogModelLike } from "@/lib/modelStore";
import type { HardwareInfo } from "@/lib/hardware";
import { dataDir } from "@/lib/paths";
import { hfSnapshotsRoot, hfBlobsRoot, hfRepoRoot } from "@/lib/store/layout";
import { writeHfFile } from "@/lib/store/hfCache";
import { imageLoras } from "@/images/loras";
import { resetSupervisorForTests, setSupervisorFactoryForTests } from "@/lib/supervisor";
import { STACK_IMAGE_ZIMAGE_MODELS } from "@/lib/modelCatalog";
import { IMAGE_FAMILIES } from "@/images/models";

const GB = 1_073_741_824;
const hw = (over: Partial<HardwareInfo> = {}): HardwareInfo => ({ platform: "darwin", arch: "arm64", totalRamGb: 128, cpuCount: 16, isAppleSilicon: true, unifiedMemoryGb: 128, cudaDevices: [], freeDiskBytes: 1500 * GB, osVersion: "test", ...over });

const sha = (bytes: string): string => createHash("sha256").update(bytes).digest("hex");
const REPO = "example/tiny-picture";
const REVISION = "r1";
function tinyPin(id: string, file: string, bytes: string, over: Partial<CatalogModelLike> = {}): CatalogModelLike {
  return { id, role: "image", repo: REPO, license: "Apache-2.0", revision: REVISION, engine: "mflux", sizing: { profile: "p16" }, download: { url: `https://huggingface.co/${REPO}/resolve/${REVISION}/${file}`, sha256: sha(bytes), approx_bytes: bytes.length, hub_file: file }, ...over };
}
const BYTES: Record<string, string> = { "weights.safetensors": "w".repeat(2048), "vae.safetensors": "v".repeat(512), "other.safetensors": "o".repeat(300) };

let envBuilt = 0;
let envReady = false;
let envDir = "";
const env: EnvDef = { name: "fake-env", approxBytes: 4096, root: () => envDir, ready: () => envReady && existsSync(join(envDir, "lib.bin")), build: async () => { envBuilt += 1; envReady = true; mkdirSync(envDir, { recursive: true }); writeFileSync(join(envDir, "lib.bin"), "e".repeat(1000)); }, stop: () => {} };
let busy: string | null = null;

function unit(over: Partial<UnitDef> = {}): UnitDef {
  return {
    id: "tiny-picture", label: "Pictures: Tiny", summary: "A test picture model.", group: "pictures", role: "image",
    pins: [tinyPin("tiny-picture", "weights.safetensors", BYTES["weights.safetensors"]!), tinyPin("tiny-picture-vae", "vae.safetensors", BYTES["vae.safetensors"]!, { component: "tiny:vae" })],
    envs: [env], usedBy: () => ["Pictures"], busy: () => busy, ...over,
  };
}
const fakeDownload = async (url: string, dest: string, opts: { onProgress?: (p: never) => void }) => {
  const file = url.split("/").at(-1)!;
  mkdirSync(join(dest, ".."), { recursive: true });
  writeFileSync(dest, BYTES[file]!);
  opts.onProgress?.({ completedBytes: BYTES[file]!.length, totalBytes: BYTES[file]!.length, itemId: file, itemCompletedBytes: BYTES[file]!.length } as never);
};

beforeEach(() => {
  clearModelsForTests(); __resetJobsForTests(); __resetHealthForTests(); __forgetUseForTests(); forgetSizes();
  envBuilt = 0; envReady = false; busy = null;
  envDir = join(dataDir, "engines", "fake-env", "1");
  rmSync(hfRepoRoot(REPO), { recursive: true, force: true }); rmSync(envDir, { recursive: true, force: true });
  __setComponentUnitsForTests([unit()]);
  __setComponentDepsForTests({ download: fakeDownload as never });
});
afterEach(() => { __setComponentUnitsForTests(null); __setComponentDepsForTests(null); clearModelsForTests(); setSupervisorFactoryForTests(null); resetSupervisorForTests(); });

test("the gated LTX-2.5 dev transformer is listed as an installable optional component", async () => {
  __setComponentUnitsForTests(null);
  const component = (await listComponents(hw())).components.find((entry) => entry.id === "ltx-2-5-22b-dev-transformer-bf16");
  expect(component).toMatchObject({ state: "notInstalled", requirement: "unsupported", can_install: false, install_block: "Install the LTX-2.5 Max model before its audio-to-video transformer.", download_bytes: 42_018_190_584 });
  expect(partDef("ltx-2-5-22b-dev-transformer-bf16")).toBeDefined();
});

test("the real list names Z-Image-Turbo as an optional picture model on a 128 GB computer, with its full size", async () => {
  __setComponentUnitsForTests(null);
  const list = await listComponents(hw());
  expect(list.tier).toBe("p128");
  const z = list.components.find((c) => c.id === "z-image-turbo")!;
  expect(z).toMatchObject({ label: partDef("z-image-turbo")!.label, group: "pictures", requirement: "optional", state: "notInstalled", can_install: true, can_uninstall: false, size_bytes: null });
  const pins = STACK_IMAGE_ZIMAGE_MODELS.reduce((sum, pin) => sum + pin.download!.approx_bytes, 0);
  expect(z.full_bytes).toBeGreaterThanOrEqual(pins);
  // The wizard's disk plan has the same row, optional (unchecked by default), and the fit uses its sums.
  const plan = diskPlanForTier("p128")!;
  const row = plan.rows.find((candidate) => candidate.id === "pictures-zimage")!;
  expect(z.plan_need).toBe("optional");
  expect(plan.default_selected).not.toContain("pictures-zimage");
  expect(z.required_free_bytes).toBe(diskTotalsFor(plan, [row.id]).required_free_bytes);
  expect(z.full_bytes).toBe(diskTotalsFor(plan, [row.id]).download_bytes);
  expect(pins).toBeGreaterThan(32e9);
  expect(pins).toBeLessThan(35e9);
  expect(list.components.every((c) => c.id && c.label && !c.label.includes("\u2014"))).toBe(true);
});

test("a smaller computer cannot install Z-Image-Turbo and is told why; the install route refuses it", async () => {
  __setComponentUnitsForTests(null);
  const list = await listComponents(hw({ unifiedMemoryGb: 32, totalRamGb: 32 }));
  const z = list.components.find((c) => c.id === "z-image-turbo")!;
  expect(z.requirement).toBe("unsupported");
  expect(z.can_install).toBe(false);
  expect(z.install_block).toBe("This needs a computer with more memory than this one.");
  await expect(startComponentInstall("z-image-turbo", hw({ unifiedMemoryGb: 32, totalRamGb: 32 }))).rejects.toMatchObject({ code: "not_available", status: 409 });
});

test("a download that does not fit the data volume is disabled with the room needed and the room left", async () => {
  __setComponentUnitsForTests(null);
  const list = await listComponents(hw({ freeDiskBytes: 20 * GB }));
  const z = list.components.find((c) => c.id === "z-image-turbo")!;
  expect(z.can_install).toBe(false);
  expect(z.install_block).toMatch(/^Not enough room: it needs about \d+ GB and this computer has \d+ GB free\. Free some space first\.$/);
  await expect(startComponentInstall("z-image-turbo", hw({ freeDiskBytes: 20 * GB }))).rejects.toMatchObject({ code: "not_enough_space" });
});

test("two installs started at once make one job, and the second joins it", async () => {
  const [one, two] = await Promise.all([startComponentInstall("tiny-picture", hw()), startComponentInstall("tiny-picture", hw())]);
  expect(two.job).toBe(one.job);
  expect([one.joined, two.joined].sort()).toEqual([false, true]);
  await __settleComponentInstallsForTests();
  expect(envBuilt).toBe(1);
});

test("install is one job: the files, then the environment; the list follows; a second install is a no-op", async () => {
  const before = (await listComponents(hw())).components.find((c) => c.id === "tiny-picture")!;
  expect(before).toMatchObject({ state: "notInstalled", download_bytes: 2048 + 512 + 4096, requirement: "optional" });
  const started = await startComponentInstall("tiny-picture", hw());
  expect(started.joined).toBe(false);
  const again = await startComponentInstall("tiny-picture", hw());
  expect(again).toMatchObject({ job: started.job, joined: true });
  expect((await listComponents(hw())).components.find((c) => c.id === "tiny-picture")).toMatchObject({ state: "installing", job: started.job, can_install: false });
  await __settleComponentInstallsForTests();
  const job = getJob(started.job!)!;
  expect(job).toMatchObject({ kind: "component.install", state: "done", role: "image", input: { component: "tiny-picture", model: "tiny-picture", label: "Pictures: Tiny" } });
  expect(job.items?.map((item) => item.id)).toEqual(["tiny-picture", "tiny-picture-vae", "env:fake-env"]);
  expect(envBuilt).toBe(1);
  const after = (await listComponents(hw())).components.find((c) => c.id === "tiny-picture")!;
  expect(after).toMatchObject({ state: "installed", download_bytes: 0, can_install: false, install_block: "It is already installed.", can_uninstall: true });
  expect(after.size_bytes).toBeGreaterThan(1000);
  expect(await startComponentInstall("tiny-picture", hw())).toMatchObject({ job: null, already: true });
});

test("an LTX Max transformer part installs into its model directory, verifies the HF digest, and is idempotent", async () => {
  const modelDir = join(dataDir, "models", "ltx25max");
  const target = join(modelDir, "diffusion_models", "ltx-2.5-22b-dev-transformer-bf16.safetensors");
  mkdirSync(join(modelDir, "diffusion_models"), { recursive: true });
  upsertModel({ id: "ltx-2-5-bf16-distilled-mlx-max", roles: ["video"], source: "catalog", provenance: { repo: "Lightricks/LTX-2.5" }, revision: "base", sha256: sha("base"), sizeBytes: 4, licence: "LTX-2.0", verifiedAt: new Date().toISOString(), modelPath: modelDir, engineRequirements: {} });
  const bytes = "verified transformer fixture";
  const digest = sha(bytes);
  const pin: CatalogModelLike = {
    id: "ltx-2-5-22b-dev-transformer-bf16", role: "video", repo: "Lightricks/LTX-2.5", license: "LTX-2.0",
    revision: "dd53cc2cd45bbeaa3563dfb575cba3f49cf44761", engine: "ltx25-max-gen", sizing: { profile: "p128" },
    download: { url: "https://huggingface.co/Lightricks/LTX-2.5/resolve/dd53cc2cd45bbeaa3563dfb575cba3f49cf44761/diffusion_models/ltx-2.5-22b-dev-transformer-bf16.safetensors", sha256: "", approx_bytes: 42_018_190_584, verifyHfEtag: true, installInto: { model: "ltx-2-5-bf16-distilled-mlx-max", path: "diffusion_models/ltx-2.5-22b-dev-transformer-bf16.safetensors" } },
  };
  const transformerUnit = unit({ id: pin.id, label: "LTX-2.5 Max dev transformer", group: "video", role: "video", pins: [pin], envs: [] });
  __setComponentUnitsForTests([transformerUnit]);
  __setComponentDepsForTests({ download: (async (_url: string, dest: string, opts: { expectedSha256FromHfEtag?: boolean }) => {
    expect(opts.expectedSha256FromHfEtag).toBe(true);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, bytes);
  }) as never });
  const before = (await listComponents(hw())).components.find((c) => c.id === pin.id)!;
  expect(before.state).toBe("notInstalled");
  await startComponentInstall(pin.id, hw());
  await __settleComponentInstallsForTests();
  expect(await Bun.file(target).text()).toBe(bytes);
  expect(getModel(pin.id)).toMatchObject({ modelPath: target, sha256: digest, verifiedAt: expect.any(String) });
  expect((await listComponents(hw())).components.find((c) => c.id === pin.id)?.state).toBe("installed");
  expect((await startComponentInstall(pin.id, hw())).already).toBe(true);
});

test("a failed install raises one Repairs item with Try again, state failed, and Try again installs", async () => {
  __setComponentDepsForTests({ download: (async () => { throw new Error("The connection dropped."); }) as never });
  const started = await startComponentInstall("tiny-picture", hw());
  await __settleComponentInstallsForTests();
  expect(getJob(started.job!)!).toMatchObject({ state: "failed", reason: "The connection dropped." });
  const item = listHealth().find((entry) => entry.code === "component-install-failed.tiny-picture")!;
  expect(item).toMatchObject({ title: "Pictures: Tiny could not be installed", cause: "The connection dropped.", fix: { label: "Try again", action: "retry_download" } });
  expect((await listComponents(hw())).components.find((c) => c.id === "tiny-picture")).toMatchObject({ state: "failed", failure: "The connection dropped.", can_install: true });
  __setComponentDepsForTests({ download: fakeDownload as never });
  const fixed = await runFix("component-install-failed.tiny-picture");
  expect(fixed).toMatchObject({ ok: true });
  await __settleComponentInstallsForTests();
  expect(listHealth().some((entry) => entry.code.startsWith("component-install-failed"))).toBe(false);
  expect((await listComponents(hw())).components.find((c) => c.id === "tiny-picture")!.state).toBe("installed");
});

test("uninstall removes the records, the hub files and the environment, reports the bytes freed, and is idempotent", async () => {
  await startComponentInstall("tiny-picture", hw());
  await __settleComponentInstallsForTests();
  const blobs = hfBlobsRoot(REPO);
  expect(readdirSync(blobs).length).toBe(2);
  const result = await uninstallComponent("tiny-picture", hw());
  expect(result).toMatchObject({ component: "tiny-picture", removed: true });
  expect(result.freed_bytes).toBeGreaterThanOrEqual(2048 + 512);
  expect(getModel("tiny-picture")).toBeNull();
  expect(getModel("tiny-picture-vae")).toBeNull();
  expect(existsSync(blobs)).toBe(false);
  expect(existsSync(hfSnapshotsRoot(REPO))).toBe(false);
  expect(existsSync(envDir)).toBe(false);
  expect(await uninstallComponent("tiny-picture", hw())).toEqual({ component: "tiny-picture", freed_bytes: 0, removed: false });
  expect((await listComponents(hw())).components.find((c) => c.id === "tiny-picture")).toMatchObject({ state: "notInstalled", size_bytes: null, uninstall_block: "It is not installed." });
});

test("a shared environment stays until the last component that runs in it leaves", async () => {
  const sibling = unit({ id: "tiny-sibling", label: "Pictures: Sibling", pins: [tinyPin("tiny-sibling", "other.safetensors", BYTES["other.safetensors"]!)] });
  __setComponentUnitsForTests([unit(), sibling]);
  await startComponentInstall("tiny-picture", hw());
  await __settleComponentInstallsForTests();
  await startComponentInstall("tiny-sibling", hw());
  await __settleComponentInstallsForTests();
  expect(readdirSync(hfBlobsRoot(REPO)).length).toBe(3);
  const first = await uninstallComponent("tiny-picture", hw());
  expect(first.removed).toBe(true);
  expect(existsSync(envDir)).toBe(true);
  expect(readdirSync(hfBlobsRoot(REPO)).length).toBe(1);
  await uninstallComponent("tiny-sibling", hw());
  expect(existsSync(envDir)).toBe(false);
  expect(existsSync(hfBlobsRoot(REPO))).toBe(false);
});

test("uninstall is refused while a request or job uses it, with the reason; the files stay", async () => {
  await startComponentInstall("tiny-picture", hw());
  await __settleComponentInstallsForTests();
  busy = "A picture is being made right now.";
  await expect(uninstallComponent("tiny-picture", hw())).rejects.toMatchObject({ code: "in_use", message: "A picture is being made right now. Try again when it finishes.", status: 409 });
  const row = (await listComponents(hw())).components.find((c) => c.id === "tiny-picture")!;
  expect(row).toMatchObject({ can_uninstall: false, uninstall_block: "A picture is being made right now. Try again when it finishes." });
  expect(getModel("tiny-picture")).not.toBeNull();
  busy = null;
  expect((await uninstallComponent("tiny-picture", hw())).removed).toBe(true);
});

test("a component that is still installing cannot be removed", async () => {
  const gate = Promise.withResolvers<void>();
  __setComponentDepsForTests({ download: (async (...args: [string, string, never]) => { await gate.promise; return fakeDownload(...args); }) as never });
  await startComponentInstall("tiny-picture", hw());
  await expect(uninstallComponent("tiny-picture", hw())).rejects.toMatchObject({ code: "in_use" });
  gate.resolve();
  await __settleComponentInstallsForTests();
});

function chatUnit(id: string, serves = "chat"): UnitDef {
  return { id, label: `Chat model: ${id}`, summary: "", group: "chat", role: "chat", serves, pins: [{ id, role: "chat", repo: "example/chat", license: "Apache-2.0", revision: "r1", engine: "llama-server", sizing: { profile: "p16" }, download: { url: `https://huggingface.co/example/chat/resolve/r1/${id}.gguf`, sha256: sha(id), approx_bytes: id.length } }], envs: [], usedBy: () => [], busy: () => null };
}
function installChatRecord(id: string): void {
  const dir = join(dataDir, "models", id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.gguf`);
  writeFileSync(path, id);
  upsertModel({ ...registerCatalogModel(chatUnit(id).pins[0]!), verifiedAt: "2026-10-17T00:00:00.000Z", modelPath: path, sizeBytes: id.length });
}

test("the chat model chat is using, and the only chat model, cannot be removed; another one can", async () => {
  const a = chatUnit("chat-a"); const b = chatUnit("chat-b");
  __setComponentUnitsForTests([a, b]);
  installChatRecord("chat-a");
  await expect(uninstallComponent("chat-a", hw())).rejects.toMatchObject({ code: "chat_model_in_use" });
  installChatRecord("chat-b");
  // chat-a sorts first, so it is the selected one; chat-b is spare.
  await expect(uninstallComponent("chat-a", hw())).rejects.toMatchObject({ code: "chat_model_in_use", message: "Chat is using this model. Pick another chat model first, then remove this one." });
  expect((await uninstallComponent("chat-b", hw())).removed).toBe(true);
  await expect(uninstallComponent("chat-a", hw())).rejects.toBeInstanceOf(ComponentError);
});

test("an unknown id is a 404; the routes answer with the list, a job and the freed bytes", async () => {
  expect((await app.request("/stack/v1/components/nope/install", { method: "POST" })).status).toBe(404);
  expect((await app.request("/stack/v1/components/nope", { method: "DELETE" })).status).toBe(404);
  const list = await (await app.request("/stack/v1/components")).json() as { components: Array<{ id: string; state: string }>; free_disk_bytes: number | null };
  expect(list.components.find((c) => c.id === "tiny-picture")?.state).toBe("notInstalled");
  const install = await app.request("/stack/v1/components/tiny-picture/install", { method: "POST" });
  expect(install.status).toBe(202);
  await __settleComponentInstallsForTests();
  const again = await app.request("/stack/v1/components/tiny-picture/install", { method: "POST" });
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ job: null, component: "tiny-picture", already_installed: true });
  const removed = await app.request("/stack/v1/components/tiny-picture", { method: "DELETE" });
  expect(removed.status).toBe(200);
  expect(await removed.json()).toMatchObject({ component: "tiny-picture", removed: true });
  busy = "A picture is being made right now.";
  await startComponentInstall("tiny-picture", hw()); await __settleComponentInstallsForTests();
  const refused = await app.request("/stack/v1/components/tiny-picture", { method: "DELETE" });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "in_use" });
});

test("last use is recorded once a minute and shows on the component", async () => {
  await startComponentInstall("tiny-picture", hw());
  await __settleComponentInstallsForTests();
  expect((await listComponents(hw())).components.find((c) => c.id === "tiny-picture")!.last_used_at).toBeNull();
  noteComponentUse("tiny-picture-vae");
  const stamp = (await listComponents(hw())).components.find((c) => c.id === "tiny-picture")!.last_used_at!;
  expect(Date.parse(stamp)).toBeGreaterThan(Date.now() - 5000);
});

test("a household LoRA is a removable item that is never installable here", async () => {
  __setComponentUnitsForTests([]);
  const original = imageLoras.list;
  const removed: string[] = [];
  (imageLoras as unknown as { list: unknown }).list = () => [{ id: "lora-abc", name: "Watercolor", bytes: 1234, base_model: "z-image-turbo" }];
  const originalRemove = imageLoras.remove;
  (imageLoras as unknown as { remove: unknown }).remove = async (id: string) => { removed.push(id); return true; };
  try {
    const row = (await listComponents(hw())).components.find((c) => c.id === "lora.picture.lora-abc")!;
    expect(row).toMatchObject({ label: "Style: Watercolor", kind: "lora", group: "loras", state: "installed", size_bytes: 1234, can_install: false, can_uninstall: true, depends_on: ["z-image-turbo"] });
    expect(await uninstallComponent("lora.picture.lora-abc", hw())).toEqual({ component: "lora.picture.lora-abc", freed_bytes: 1234, removed: true });
    expect(removed).toEqual(["lora-abc"]);
  } finally { (imageLoras as unknown as { list: unknown }).list = original; (imageLoras as unknown as { remove: unknown }).remove = originalRemove; }
});

test("the real component ids are unique and every required one is a pin of the install plan", async () => {
  __setComponentUnitsForTests(null);
  const ids = componentDefs().map((def) => def.id);
  expect(new Set(ids).size).toBe(ids.length);
  createJob({ kind: "noop" });
  const list = await listComponents(hw());
  for (const row of list.components.filter((c) => c.requirement === "required" && c.id !== "ffmpeg")) expect(row.requirement_reason).toBe("Home installs this on a computer of this size.");
});

test("the Parakeet listening model shows a plain name, not its raw id", async () => {
  __setComponentUnitsForTests(null);
  createJob({ kind: "noop" });
  const row = (await listComponents(hw())).components.find((c) => c.id === "parakeet-tdt-0.6b-v2-int8");
  expect(row?.label).toBe(partDef("parakeet-tdt-0.6b-v2-int8")!.label);
  expect(row?.summary).not.toBe("");
});

// ---- LTX licence acknowledgement remains for LTX-2.5 ----

test("the component list retires Detailed while keeping current video components", async () => {
  __setComponentUnitsForTests(null);
  const list = await listComponents(hw());
  expect(list.components.some((component) => component.id === "ltx-2-3-distilled-mlx")).toBe(false);
  expect(list.components.find((component) => component.id === "fastwan2-2-ti2v-5b-mlx-bf16")?.label).toBe(partDef("fastwan2-2-ti2v-5b-mlx-bf16")!.neutralLabel);
  expect(list.components.find((component) => component.id === "ltx-2-5-q8-distilled-mlx")).toBeDefined();
});

test("Detailed video does not install until the licence is accepted, then installs and asks no more", async () => {
  const { LTX_LICENCE_NOTICE } = await import("@/lib/modelCatalog");
  const { licenceAcceptance } = await import("@/lib/licenceAcceptance");
  rmSync(join(dataDir, "licence-acceptances.json"), { force: true });
  __setComponentUnitsForTests([unit({ id: "tiny-detailed", licenceNotice: LTX_LICENCE_NOTICE })]);
  const view = (await listComponents(hw())).components.find((c) => c.id === "tiny-detailed")!;
  expect(view.licence).toMatchObject({ id: LTX_LICENCE_NOTICE.id, accepted_at: null });
  await expect(startComponentInstall("tiny-detailed", hw())).rejects.toMatchObject({ code: "licence_required", status: 409 });
  await expect(startComponentInstall("tiny-detailed", hw(), { licence: "some-other-licence" })).rejects.toMatchObject({ code: "licence_required" });
  expect(licenceAcceptance(LTX_LICENCE_NOTICE.id)).toBeNull();
  expect(getJob("none")).toBeNull();
  const started = await startComponentInstall("tiny-detailed", hw(), { licence: LTX_LICENCE_NOTICE.id, by: "an admin" });
  expect(started.job).not.toBeNull();
  await __settleComponentInstallsForTests();
  expect(licenceAcceptance(LTX_LICENCE_NOTICE.id)).toMatchObject({ licence: LTX_LICENCE_NOTICE.id, by: "an admin" });
  expect((await listComponents(hw())).components.find((c) => c.id === "tiny-detailed")!.licence!.accepted_at).not.toBeNull();
  // After a removal, the next install does not ask again.
  await uninstallComponent("tiny-detailed");
  expect((await startComponentInstall("tiny-detailed", hw())).job).not.toBeNull();
  await __settleComponentInstallsForTests();
  rmSync(join(dataDir, "licence-acceptances.json"), { force: true });
});

test("the install route takes the accepted licence in its body and refuses without it", async () => {
  const { LTX_LICENCE_NOTICE } = await import("@/lib/modelCatalog");
  rmSync(join(dataDir, "licence-acceptances.json"), { force: true });
  __setComponentUnitsForTests([unit({ id: "tiny-detailed", licenceNotice: LTX_LICENCE_NOTICE })]);
  const refused = await app.request("/stack/v1/components/tiny-detailed/install", { method: "POST" });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "licence_required" });
  const accepted = await app.request("/stack/v1/components/tiny-detailed/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accepted_licence: LTX_LICENCE_NOTICE.id, accepted_by: "an admin" }) });
  expect(accepted.status).toBe(202);
  await __settleComponentInstallsForTests();
  rmSync(join(dataDir, "licence-acceptances.json"), { force: true });
});

// Owner decision 2026-12-08: coding is one more lane on the chat process, so the Qwen4 lineup is the p128 chat pick and the 8B stays the smaller tiers' one.
test("the Qwen4 chat model is a component on p128 and p64, required only where the tier plans it, and unsupported on p32", async () => {
  __setComponentUnitsForTests(null);
  for (const gb of [128, 64]) {
    const list = await listComponents(hw({ unifiedMemoryGb: gb, totalRamGb: gb }));
    const qwen4 = list.components.find((c) => c.id === "qwen4-35b-a3b-heretic-v2-ud-q4-k-xl")!;
    expect(qwen4).toBeDefined();
    expect(qwen4.requirement).toBe(gb === 128 ? "required" : "optional");
    expect(qwen4.plan_need).toBe(gb === 128 ? "required" : null);
    // Splash's draft rides beside the model inside the same unit.
    expect(qwen4.full_bytes).toBe(36_239_364_384 + 790_326_352);
    expect(qwen4.install_block).toBeNull();
    // The tier's own chat model is still required; p128 leaves the 8B out of its preset, so the 8B is optional there.
    expect(list.components.find((c) => c.id === (gb === 128 ? "qwen4-35b-a3b-heretic-v2-ud-q4-k-xl" : "qwen3-8b-instruct-q4-k-m"))!.requirement).toBe("required");
    if (gb === 128) expect(list.components.find((c) => c.id === "qwen3-8b-instruct-q4-k-m")!.requirement).toBe("optional");
  }
  const small = await listComponents(hw({ unifiedMemoryGb: 32, totalRamGb: 32 }));
  expect(small.components.find((c) => c.id === "qwen4-35b-a3b-heretic-v2-ud-q4-k-xl")!.requirement).toBe("unsupported");
});

// ---- INSTALL-EVERYTHING-01: every picture model the Stack can run is a component Settings can install ----

test("every picture family has a component of its own, sized by its install-plan row", async () => {
  __setComponentUnitsForTests(null);
  const ids = new Set(componentDefs().map((def) => def.id));
  for (const family of Object.keys(IMAGE_FAMILIES)) expect(ids.has(family)).toBe(true);
  const planRows = new Set(diskPlanForTier("p128")!.rows.map((row) => row.id));
  // A component's row is the plan row named for it, or (where the tier's lineup swaps a part, as p128 does for pictures and voice) the row that holds its model.
  const planned = new Set(diskPlanForTier("p128")!.rows.flatMap((row) => row.model_ids));
  const left = new Set(["flux3-image-klein", "voxcpm2-bf16", "chatterbox-turbo-fp16", "qwen4-35b-a3b-heretic-v2-ud-q4-k-xl"]);
  for (const [component, row] of Object.entries(DISK_ROW)) if (ids.has(component) && !left.has(component)) expect([component, planRows.has(row)]).toEqual([component, true]);
  for (const component of left) expect(planned.has(component)).toBe(component !== "chatterbox-turbo-fp16");
  const ernie = (await listComponents(hw())).components.find((c) => c.id === "ernie-image-turbo")!;
  expect(ernie).toMatchObject({ label: partDef("ernie-image-turbo")!.label, group: "pictures", can_install: expect.any(Boolean) });
  expect(ernie.full_bytes).toBeGreaterThan(15e9);
  const qwen = (await listComponents(hw())).components.find((c) => c.id === "qwen-image-2512-q8")!;
  expect(qwen).toMatchObject({ label: partDef("qwen-image-2512-q8")!.label, group: "pictures", requirement: "optional" });
  expect(qwen.full_bytes).toBeGreaterThan(35e9);
  expect((await listComponents(hw({ unifiedMemoryGb: 64, totalRamGb: 64 }))).components.find((c) => c.id === "qwen-image-2512-q8")!.requirement).toBe("unsupported");
});

test("the real list has a beat analysis unit with no model files that installs the beats environment", async () => {
  __setComponentUnitsForTests(null);
  const unit = componentDefs().find((candidate) => candidate.id === "beats-analysis")!;
  expect(unit).toBeTruthy();
  expect(unit.pins).toEqual([]);
  expect(unit.envs.map((e) => e.name)).toEqual(["beats"]);
  expect(unit.busy()).toBeNull();
  const list = await listComponents(hw());
  const view = list.components.find((candidate) => candidate.id === "beats-analysis")!;
  expect(view).toMatchObject({ label: partDef("beats-analysis")!.label, group: "stems", requirement: "optional", used_by: ["Cut to the beat in a video edit"] });
});

test("ffmpeg is a listed, required tool with its size, licence and a row in the wizard's disk plan", async () => {
  __setComponentUnitsForTests(null);
  const unit = componentDefs().find((candidate) => candidate.id === "ffmpeg")!;
  expect(unit).toBeTruthy();
  expect(unit.pins).toEqual([]);
  expect(unit.envs.map((e) => e.name)).toEqual(["ffmpeg"]);
  expect(DISK_ROW.ffmpeg).toBe("ffmpeg");
  const row = diskPlanForTier("p128")!.rows.find((candidate) => candidate.id === "ffmpeg")!;
  expect(row).toMatchObject({ need: "required", selectable: false, download_bytes: 32_902_204 });
  for (const tier of ["p16", "p32", "p64", "p128"] as const) expect(diskPlanForTier(tier)!.default_selected).toContain("ffmpeg");
  const view = (await listComponents(hw())).components.find((candidate) => candidate.id === "ffmpeg")!;
  expect(view).toMatchObject({ label: partDef("ffmpeg")!.label, summary: partDef("ffmpeg")!.description, group: "tools", plan_need: "required", requirement: "required", can_uninstall: false });
  expect(view.licence_name).toContain("GPL-3.0-or-later");
  expect(view.full_bytes).toBe(32_902_204);
});

test("fpcalc is a listed song naming tool with the Chromaprint LGPL licence", async () => {
  __setComponentUnitsForTests(null);
  const unit = componentDefs().find((candidate) => candidate.id === "fpcalc")!;
  expect(unit).toBeTruthy();
  expect(unit.pins).toEqual([]);
  expect(unit.envs.map((e) => e.name)).toEqual(["fpcalc"]);
  const view = (await listComponents(hw())).components.find((candidate) => candidate.id === "fpcalc")!;
  expect(view).toMatchObject({ label: partDef("fpcalc")!.label, summary: partDef("fpcalc")!.description, group: "tools", licence_name: "LGPL-2.1-or-later" });
});

test("sponsorsieve-int8 is a listed optional Apache-2.0 part with one pinned two-file directory model and no environment", async () => {
  __setComponentUnitsForTests(null);
  const unit = componentDefs().find((candidate) => candidate.id === "sponsorsieve-int8")!;
  expect(unit).toMatchObject({ label: "SponsorSieve", group: "tools", role: "media" });
  expect(unit.envs).toEqual([]);
  expect(unit.pins.map((pin) => [pin.id, pin.license, pin.component, pin.revision])).toEqual([["sponsorsieve-int8", "Apache-2.0", "ad-detection", "9be56f23d866e4a542977495476d9829dbcb81dc"]]);
  expect(unit.pins[0]!.download!.sha256).toBe("521f995d537798f5db05648414453e2c94aca9118c1c288712dfec9d94f59956");
  expect(unit.pins[0]!.download!.files!.map((file) => file.path)).toEqual(["model_int8.onnx", "tokenizer.json"]);
  expect(DISK_ROW[unit.id]).toBe("sponsorsieve");
  const view = (await listComponents(hw())).components.find((candidate) => candidate.id === unit.id)!;
  expect(view.install_block).toBeNull();
  expect(view.licence).toBeNull();
});

test("shazam-signature is a listed MIT song signature tool and explains unsupported platforms", async () => {
  __setComponentUnitsForTests(null);
  const unit = componentDefs().find((candidate) => candidate.id === "shazam-signature")!;
  expect(unit).toMatchObject({ label: partDef("shazam-signature")!.label, summary: partDef("shazam-signature")!.description, group: "tools", role: "media", licenceName: "MIT" });
  expect(unit.pins).toEqual([]);
  expect(unit.envs.map((environment) => environment.name)).toEqual(["shazam-signature"]);
  expect(unit.envs[0]!.approxBytes).toBe(1_700_000);
  expect(DISK_ROW[unit.id]).toBe("shazam-signature");
  const view = (await listComponents(hw())).components.find((candidate) => candidate.id === unit.id)!;
  expect(view.install_block).toBeNull();
  expect(view.licence_name).toBe("MIT");
});

// SPEECH-ROW-COMPANION-01: SponsorSieve is an optional companion with its own part and its own disk row; it never decides the speech model's state, size or label.
function markInstalled(pinId: string): void {
  const path = join(dataDir, "models", pinId);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "marker.bin"), "x");
  upsertModel({ ...registerCatalogModel(componentDefs().flatMap((u) => u.pins).find((pin) => pin.id === pinId)!), verifiedAt: "2026-11-29T00:00:00.000Z", modelPath: path, sizeBytes: 1 });
}

test("an installed speech model reads installed while SponsorSieve is missing, and SponsorSieve is its own installable row", async () => {
  __setComponentUnitsForTests(null);
  const parakeet = componentDefs().find((u) => u.id === "parakeet-tdt-0.6b-v2-int8")!;
  expect(parakeet.pins.map((pin) => pin.id)).not.toContain("sponsorsieve-int8");
  for (const pin of parakeet.pins) markInstalled(pin.id);
  forgetSizes();
  const list = (await listComponents(hw())).components;
  const speech = list.find((c) => c.id === "parakeet-tdt-0.6b-v2-int8")!;
  const sieve = list.find((c) => c.id === "sponsorsieve-int8")!;
  expect(speech.state).toBe("installed");
  expect(speech.download_bytes).toBe(0);
  expect(speech.label).toBe(partDef("parakeet-tdt-0.6b-v2-int8")!.label);
  expect(sieve).toMatchObject({ label: "SponsorSieve", state: "notInstalled", can_install: true, download_bytes: 154222984, full_bytes: 154222984 });
  expect(sieve.id).not.toBe(speech.id);
});

test("SponsorSieve installed alone changes nothing about a missing speech model, and the disk plan lists it as its own row", async () => {
  __setComponentUnitsForTests(null);
  markInstalled("sponsorsieve-int8");
  forgetSizes();
  const list = (await listComponents(hw())).components;
  expect(list.find((c) => c.id === "sponsorsieve-int8")!.state).toBe("installed");
  expect(list.find((c) => c.id === "parakeet-tdt-0.6b-v2-int8")!.state).toBe("notInstalled");
  const plan = diskPlanForTier("p128")!;
  const stt = plan.rows.find((r) => r.id === "stt")!;
  const row = plan.rows.find((r) => r.id === "sponsorsieve")!;
  expect(stt.model_ids).not.toContain("sponsorsieve-int8");
  expect(row.model_ids).toEqual(["sponsorsieve-int8"]);
  expect(row.download_bytes).toBe(154222984);
});

test("a gated download ends as needs_token; saving the token retries the same install and it finishes", async () => {
  __resetGatedForTests();
  let token = "";
  __setComponentDepsForTests({ download: (async (url: string, dest: string, opts: never) => { if (!token) throw new GatedDownloadError("huggingface.co", 403, false); return fakeDownload(url, dest, opts); }) as never });
  const started = await startComponentInstall("tiny-picture", hw());
  await __settleComponentInstallsForTests();
  const failed = getJob(started.job!)!;
  expect(failed).toMatchObject({ state: "failed", status: "needs_token", reason: "This model is gated on Hugging Face. Paste a Hugging Face access token to download it.", result: { code: "needs_token", model: "tiny-picture", host: "huggingface.co" } });
  const listed = await (await app.request("/stack/v1/downloads/gated")).json() as { gated: Array<{ id: string }>; has_token: boolean };
  expect(listed.gated.map((row) => row.id)).toEqual(["tiny-picture"]);
  expect((await app.request("/stack/v1/downloads/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "has a space" }) })).status).toBe(400);
  token = "hf_test_token_value";
  const saved = await app.request("/stack/v1/downloads/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  expect(saved.status).toBe(200);
  const body = await saved.json() as { started: string[] };
  expect(body.started).toEqual(["tiny-picture"]);
  expect(JSON.stringify(body)).not.toContain(token);
  await __settleComponentInstallsForTests();
  expect((await listComponents(hw())).components.find((c) => c.id === "tiny-picture")?.state).toBe("installed");
  expect(listGated()).toEqual([]);
  expect(String(settingValues()["stack.updates.hf_token"])).toBe(token);
});

test("a part that completes itself gets the file an update added, and nothing else is fetched", async () => {
  // Installed before the update: the part had one pin.
  __setComponentUnitsForTests([unit({ pins: [unit().pins[0]!], complete: true })]);
  await startComponentInstall("tiny-picture", hw());
  await __settleComponentInstallsForTests();
  // The update adds a second pin.
  __setComponentUnitsForTests([unit({ complete: true })]);
  expect(await completeStartedParts(hw())).toEqual(["tiny-picture"]);
  await __settleComponentInstallsForTests();
  expect((await listComponents(hw())).components.find((c) => c.id === "tiny-picture")).toMatchObject({ state: "installed" });
  expect(await completeStartedParts(hw())).toEqual([]);
});

test("a part never installed, removed, or not marked to complete itself is left alone", async () => {
  __setComponentUnitsForTests([unit({ complete: true })]);
  expect(await completeStartedParts(hw())).toEqual([]);
  __setComponentUnitsForTests([unit({ pins: [unit().pins[0]!] })]);
  await startComponentInstall("tiny-picture", hw());
  await __settleComponentInstallsForTests();
  __setComponentUnitsForTests([unit()]);
  expect(await completeStartedParts(hw())).toEqual([]);
});

test("Look completes itself, so a hub that had it gets the place fingerprint model on the next start", () => {
  __setComponentUnitsForTests(null);
  expect(componentDefs().find((c) => c.id === "tool-look")?.complete).toBe(true);
});
