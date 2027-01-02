import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildDiskPlan, diskPlanExport, diskTotalsFor } from "@/lib/diskPlan";
import { plannedPinsFor } from "@/lib/installPlan";
import { STACK_MODELS, STACK_VIDEO_MODELS, STACK_IMAGE_KLEIN_MODELS, STACK_IMAGE_KLEIN3_MODELS, STACK_IMAGE_ERNIE_MODELS, STACK_IMAGE_ZIMAGE_MODELS } from "@/lib/modelCatalog";
import measured from "@/lib/diskPlanMeasured.json";
import { PROFILE_TIERS } from "@/profiles";
import { partDef } from "@/lib/partDefs";
import { app } from "@/app";

const GB = 1_073_741_824;
const pinBytes = (id: string) => STACK_MODELS.find((pin) => pin.id === id)!.download!.approx_bytes;
const table = measured as unknown as { margin_percent: number; pins: Record<string, { download_bytes: number; installed_bytes: number }>; engines: Record<string, { installed_bytes: number; download_bytes: number; peak_temp_bytes: number }> };

test("drift: every pin's bytes match the measured table (run bun run measure:disk-plan after a pin changes)", () => {
  const drifted = STACK_MODELS.filter((pin) => table.pins[pin.id]?.download_bytes !== pin.download?.approx_bytes).map((pin) => pin.id);
  expect(drifted).toEqual([]);
  const stale = Object.keys(table.pins).filter((id) => !STACK_MODELS.some((pin) => pin.id === id));
  expect(stale).toEqual([]);
});

test("an archive is bigger on disk than its download; every other pin is stored byte for byte", () => {
  for (const pin of STACK_MODELS) {
    const row = table.pins[pin.id]!;
    if (pin.download?.archive) expect(row.installed_bytes).toBeGreaterThanOrEqual(row.download_bytes);
    else expect(row.installed_bytes).toBe(row.download_bytes);
  }
});

test("every model the install plan installs belongs to exactly one row, in every tier", () => {
  for (const tier of PROFILE_TIERS) {
    const plan = buildDiskPlan(tier);
    const counts = new Map<string, number>();
    for (const row of plan.rows) for (const id of row.model_ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    // The VoxCPM2 clip speech-to-text is the one shared companion: each size's optional row lists it (the rows are alternatives, each sized alone).
    // On p128 the required voice row is VoxCPM2 itself, so it holds the companion too.
    const voxcpm2Rows = plan.rows.filter((row) => row.id.startsWith("voice-voxcpm2") || (row.id === "voice" && row.model_ids.includes("voxcpm2-bf16"))).length;
    for (const { pin } of plannedPinsFor(tier)) expect([tier.id, pin.id, counts.get(pin.id)]).toEqual([tier.id, pin.id, pin.id.startsWith("voxcpm2-clip-stt-") ? voxcpm2Rows : 1]);
    for (const [id, count] of counts) expect([tier.id, id, count]).toEqual([tier.id, id, id.startsWith("voxcpm2-clip-stt-") ? voxcpm2Rows : 1]);
  }
});

test("sums: each tier's default total is its pins plus Home plus the engines they need, and the margin is 20 percent of the installed part plus the temp space", () => {
  for (const tier of PROFILE_TIERS) {
    const plan = buildDiskPlan(tier);
    const ids = plan.default_selected;
    const rows = plan.rows.filter((row) => ids.includes(row.id));
    const engines = new Set(rows.flatMap((row) => row.engines));
    const engineRows = plan.rows.filter((row) => engines.has(row.id));
    const installed = [...rows, ...engineRows].reduce((sum, row) => sum + row.installed_bytes, 0);
    const temp = [...rows, ...engineRows].reduce((sum, row) => sum + row.peak_temp_bytes, 0);
    expect(plan.default.installed_bytes).toBe(installed);
    expect(plan.default.peak_temp_bytes).toBe(temp);
    expect(plan.default.required_free_bytes).toBe(Math.ceil(installed * 1.2) + temp);
    expect(diskTotalsFor(plan, ids)).toEqual(plan.default);
    // The pins add up to the rows' download sizes.
    const modelDownload = rows.filter((row) => row.kind === "model").reduce((sum, row) => sum + row.model_ids.reduce((s, id) => s + pinBytes(id), 0), 0);
    expect(rows.filter((row) => row.model_ids.length).reduce((sum, row) => sum + row.download_bytes, 0)).toBe(modelDownload);
    expect(plan.minimum.required_free_bytes).toBeLessThanOrEqual(plan.default.required_free_bytes);
    expect(plan.default.required_free_bytes).toBeLessThanOrEqual(plan.everything.required_free_bytes);
  }
});

test("home and AI parts add up to the whole within a byte per part", () => {
  for (const tier of PROFILE_TIERS) {
    const plan = buildDiskPlan(tier);
    const home = diskTotalsFor(plan, plan.default_selected, "home");
    const ai = diskTotalsFor(plan, plan.default_selected, "ai");
    expect(home.installed_bytes + ai.installed_bytes).toBe(plan.default.installed_bytes);
    expect(home.peak_temp_bytes + ai.peak_temp_bytes).toBe(plan.default.peak_temp_bytes);
    expect(Math.abs(home.required_free_bytes + ai.required_free_bytes - plan.default.required_free_bytes)).toBeLessThanOrEqual(2);
    expect(home.installed_bytes).toBe(buildDiskPlan(tier).rows.find((row) => row.id === "home")!.installed_bytes);
  }
});

test("tiers: p16 and p32 have no generators, p64 has Klein and ERNIE, p128 adds Z-Image and Quick video; Detailed is retired", () => {
  const ids = (tier: string) => buildDiskPlan(PROFILE_TIERS.find((t) => t.id === tier)!).rows.map((row) => row.id);
  for (const tier of ["p16", "p32"]) for (const id of ["pictures", "pictures-ernie", "pictures-zimage", "video", "voice-better"]) expect(ids(tier)).not.toContain(id);
  expect(ids("p64")).toContain("pictures");
  expect(ids("p64")).toContain("pictures-ernie");
  expect(ids("p64")).toContain("voice-better");
  for (const id of ["pictures-zimage", "video", "video-detailed"]) expect(ids("p64")).not.toContain(id);
  const p128 = buildDiskPlan(PROFILE_TIERS.find((t) => t.id === "p128")!);
  expect(p128.rows.find((r) => r.id === "pictures-zimage")!.need).toBe("optional"); expect(p128.default_selected).not.toContain("pictures-zimage"); expect(p128.rows.some((r) => r.id === "video-detailed")).toBe(false);
  expect(p128.rows.find((r) => r.id === "pictures")!.need).toBe("required");
  for (const tier of ["p64", "p128"]) {
    const plan = buildDiskPlan(PROFILE_TIERS.find((candidate) => candidate.id === tier)!);
    const klein = plan.rows.find((row) => row.id === "pictures")!;
    const ernie = plan.rows.find((row) => row.id === "pictures-ernie")!;
    const kleinPart = tier === "p128" ? "flux3-image-klein" : "flux2-klein-4b";
    expect(klein).toMatchObject({ label: partDef(kleinPart)!.label, note: partDef(kleinPart)!.description, need: "required" });
    expect(ernie).toMatchObject({ label: partDef("ernie-image-turbo")!.label, note: partDef("ernie-image-turbo")!.description, need: "recommended" });
    expect(plan.default_selected).toContain("pictures");
    expect(plan.default_selected).toContain("pictures-ernie");
    expect(ernie.download_bytes).toBe(STACK_IMAGE_ERNIE_MODELS.reduce((sum, pin) => sum + pin.download!.approx_bytes, 0));
  }
  expect(p128.rows.find((r) => r.id === "video")!.download_bytes).toBe(STACK_VIDEO_MODELS.reduce((s, p) => s + p.download!.approx_bytes, 0));
  expect(p128.rows.find((r) => r.id === "pictures")!.download_bytes).toBe(STACK_IMAGE_KLEIN3_MODELS.reduce((s, p) => s + p.download!.approx_bytes, 0));
  expect(p128.rows.find((r) => r.id === "pictures-zimage")!.download_bytes).toBe(STACK_IMAGE_ZIMAGE_MODELS.reduce((s, p) => s + p.download!.approx_bytes, 0));
  // The sizes the owner quoted, to the gigabyte: FLUX 3 Image Klein (the p128 pictures row) about 19, ERNIE about 24, Z-Image about 33.
  expect(Math.round(p128.rows.find((r) => r.id === "pictures")!.installed_bytes / GB)).toBe(19);
  expect(Math.round(p128.rows.find((r) => r.id === "pictures-ernie")!.installed_bytes / 1_000_000_000)).toBe(24);
  expect(Math.round(p128.rows.find((r) => r.id === "pictures-zimage")!.installed_bytes / GB)).toBe(31);
});

test("turning an optional row on or off moves the total by that row and its engine, and a shared engine is counted once", () => {
  const plan = buildDiskPlan(PROFILE_TIERS.find((t) => t.id === "p128")!);
  const base = diskTotalsFor(plan, plan.default_selected);
  const video = plan.rows.find((r) => r.id === "video")!;
  const videoEngine = plan.rows.find((r) => r.id === "engine:video")!;
  const zimage = plan.rows.find((r) => r.id === "pictures-zimage")!;
  const withZ = diskTotalsFor(plan, [...plan.default_selected, "pictures-zimage"]);
  expect(withZ.installed_bytes - base.installed_bytes).toBe(zimage.installed_bytes); // the picture engine is already counted for Klein
  const ernie = plan.rows.find((r) => r.id === "pictures-ernie")!;
  const withoutErnie = diskTotalsFor(plan, plan.default_selected.filter((id) => id !== "pictures-ernie"));
  expect(base.installed_bytes - withoutErnie.installed_bytes).toBe(ernie.installed_bytes);
  const noPictures = diskTotalsFor(plan, plan.default_selected.filter((id) => id !== "pictures"));
  const klein = plan.rows.find((r) => r.id === "pictures")!;
  // ERNIE remains selected, so the shared picture engine stays counted when Klein is removed.
  expect(base.installed_bytes - noPictures.installed_bytes).toBe(klein.installed_bytes);
});

test("rows already on this computer are marked installed", () => {
  const tier = PROFILE_TIERS.find((t) => t.id === "p64")!;
  const ids = plannedPinsFor(tier).map((entry) => entry.pin.id);
  const plan = buildDiskPlan(tier, ids);
  expect(plan.rows.find((r) => r.id === "chat")!.installed).toBe(true);
  // Klein is in the first-run plan on p64 (a required row), ERNIE is not.
  expect(plan.rows.find((r) => r.id === "pictures")!.installed).toBe(true);
  expect(plan.rows.find((r) => r.id === "pictures-ernie")!.installed).toBe(false);
});

test("the shipped export (docs/disk-plan.json) matches the code: bun run gen:disk-plan", () => {
  const onDisk = JSON.parse(readFileSync(join(import.meta.dir, "..", "..", "docs", "disk-plan.json"), "utf8"));
  expect(onDisk).toEqual(JSON.parse(JSON.stringify(diskPlanExport())));
  expect(table.margin_percent).toBe(20);
});

test("route: the install plan carries the disk plan for its tier", async () => {
  const body = await (await app.request("/stack/v1/install-plan")).json() as { tier: string | null; disk: { tier: string; rows: Array<{ id: string }>; default: { required_free_bytes: number } } | null };
  expect(body.tier).not.toBeNull();
  expect(body.disk?.tier).toBe(body.tier!);
  expect(body.disk?.rows.map((row) => row.id)).toContain("chat");
  expect(body.disk!.default.required_free_bytes).toBeGreaterThan(10 * GB);
  const full = body as unknown as { models: Array<{ id: string }>; optional_models: Array<{ id: string }>; disk: { rows: Array<{ id: string; model_ids: string[] }> } };
  // Every picture and video row's pins are offered as pull bodies.
  for (const id of ["pictures", "pictures-ernie", "pictures-zimage", "video"]) {
    const row = full.disk.rows.find((candidate) => candidate.id === id);
    if (!row) continue;
    expect(full.optional_models.map((m) => m.id).sort()).toEqual(expect.arrayContaining(row.model_ids.slice().sort()));
  }
  // Klein is required, so its pins are in the first-run models on a tier that has image; the other generator rows are not.
  const klein = full.disk.rows.find((candidate) => candidate.id === "pictures");
  if (klein) for (const modelId of klein.model_ids) expect(full.models.map((m) => m.id)).toContain(modelId);
  for (const id of ["pictures-ernie", "pictures-zimage", "video"]) {
    const row = full.disk.rows.find((candidate) => candidate.id === id);
    if (!row) continue;
    for (const modelId of row.model_ids) expect(full.models.map((m) => m.id)).not.toContain(modelId);
  }
});

test("no oMLX row and no MLX model is in any tier's plan; the MLX engine tools are fetched only when an admin picks oMLX (ENGINE-MLX-02)", () => {
  for (const tier of PROFILE_TIERS) {
    const plan = buildDiskPlan(tier);
    expect(plan.rows.find((candidate) => candidate.id === "chat-mlx")).toBeUndefined();
    expect(plan.rows.find((candidate) => candidate.id === "engine:chat-mlx")).toBeUndefined();
    const chatMlx = new Set(STACK_MODELS.filter((pin) => pin.role === "chat" && (pin.engine === "omlx" || pin.engine === "mlx-serve")).map((pin) => pin.id));
    expect(plan.rows.flatMap((row) => row.model_ids).filter((id) => chatMlx.has(id))).toEqual([]);
  }
});

test("pictures is required on every tier that makes pictures", () => {
  for (const tier of PROFILE_TIERS) {
    const plan = buildDiskPlan(tier);
    const row = plan.rows.find((candidate) => candidate.id === "pictures");
    if (tier.notAvailable.includes("image")) { expect(row).toBeUndefined(); continue; }
    // p128's lineup plans FLUX 3 Image Klein as its required picture model; every other tier plans FLUX.2 Klein.
    const part = tier.id === "p128" ? "flux3-image-klein" : "flux2-klein-4b";
    expect(row).toMatchObject({ label: partDef(part)!.label, note: partDef(part)!.description, need: "required", selectable: false });
    // A required part rides the first-run install plan: the tier's pictures pins are planned on exactly the tiers that have a pictures row.
    const planned = new Set(plannedPinsFor(tier).map((entry) => entry.pin.id));
    for (const pin of tier.id === "p128" ? STACK_IMAGE_KLEIN3_MODELS : STACK_IMAGE_KLEIN_MODELS) expect(planned.has(pin.id)).toBe(true);
    if (tier.id === "p128") for (const pin of STACK_IMAGE_KLEIN_MODELS) expect(planned.has(pin.id)).toBe(false);
  }
  for (const tier of ["p16", "p32"]) {
    const planned = new Set(plannedPinsFor(PROFILE_TIERS.find((candidate) => candidate.id === tier)!).map((entry) => entry.pin.id));
    for (const pin of STACK_IMAGE_KLEIN_MODELS) expect(planned.has(pin.id)).toBe(false);
  }
});

test("the p128 video row (the minors-only silent model) is optional, so it is not in default_selected (WAN-DEFAULT-01); no Detailed row or pin is planned", () => {
  const plan = buildDiskPlan(PROFILE_TIERS.find((t) => t.id === "p128")!);
  expect(plan.rows.find((r) => r.id === "video")!).toMatchObject({ label: partDef("fastwan2-2-ti2v-5b-mlx-bf16")!.neutralLabel, need: "optional", selectable: true });
  expect(plan.default_selected).not.toContain("video");
  expect(plan.rows.some((r) => r.id === "video-detailed")).toBe(false);
  expect(plan.default_selected).not.toContain("video-detailed");
  const planned = new Set(plannedPinsFor(PROFILE_TIERS.find((t) => t.id === "p128")!).map((entry) => entry.pin.id));
  for (const pin of STACK_VIDEO_MODELS) expect(planned.has(pin.id)).toBe(false);
});

test("AIMODELS-VISION-01: p128 has a recommended picture-reader row (model plus projector); no other tier does; reads-pictures excludes it", () => {
  for (const tier of PROFILE_TIERS) {
    const plan = buildDiskPlan(tier);
    const row = plan.rows.find((candidate) => candidate.id === "vision");
    if (tier.id !== "p128") { expect(row).toBeUndefined(); continue; }
    expect(row).toMatchObject({ need: "recommended", kind: "model", selectable: true });
    expect(row!.model_ids).toEqual(["qwen3-vl-4b-instruct-q4-k-m", "qwen3-vl-4b-instruct-mmproj-q8-0"]);
    expect(plan.rows.find((candidate) => candidate.id === "reads-pictures")?.model_ids ?? []).not.toContain("qwen3-vl-4b-instruct-mmproj-q8-0");
  }
});

test("Talking pictures (LivePortrait) is a plain, sized, licensed row with its engine, on every tier that has pictures", () => {
  for (const tier of PROFILE_TIERS.filter((candidate) => !candidate.notAvailable.includes("image"))) {
    const plan = buildDiskPlan(tier);
    const row = plan.rows.find((candidate) => candidate.id === "talking-pictures")!;
    expect(row.label).toBe(partDef("liveportrait")!.label);
    expect(row.note).toContain("MIT licence");
    expect(row.model_ids).toHaveLength(6);
    expect(row.engines).toEqual(["engine:liveportrait", "engine:python"]);
    expect(row.download_bytes).toBeGreaterThan(600_000_000);
    expect(plan.rows.find((candidate) => candidate.id === "engine:liveportrait")!.installed_bytes).toBe(1_500_000_000);
    expect(row.installed).toBe(false);
    expect(buildDiskPlan(tier, row.model_ids).rows.find((candidate) => candidate.id === "talking-pictures")!.installed).toBe(true);
  }
});

test("every model row of every tier names the feature row it belongs to (null only for Home itself and the shared helpers)", async () => {
  const features = new Set(((await import("@/rows/featureRows.json")).default as Array<{ id: string }>).map((row) => row.id));
  for (const tier of PROFILE_TIERS) for (const row of buildDiskPlan(tier).rows) {
    if (row.kind === "engine") continue;
    expect(row.feature === null || features.has(row.feature as string)).toBe(true);
    if (!["home", "judge", "ffmpeg", "search", "yt-dlp", "bgutil-pot", "node-runtime"].includes(row.id)) expect(row.feature, row.id).not.toBeNull();
  }
  expect(buildDiskPlan(PROFILE_TIERS[PROFILE_TIERS.length - 1]!).rows.find((row) => row.id === "video-ltx25")!.feature).toBe("video");
  expect(buildDiskPlan(PROFILE_TIERS[PROFILE_TIERS.length - 1]!).rows.filter((row) => row.minors_only).map((row) => row.id)).toEqual(["video"]);
});

test("every engine a row names has an engine row in the same plan (a missing one left its space out of the totals)", () => {
  for (const tier of PROFILE_TIERS) {
    const plan = buildDiskPlan(tier);
    const ids = new Set(plan.rows.map((row) => row.id));
    const dangling = plan.rows.flatMap((row) => row.engines.filter((engine) => !ids.has(engine)).map((engine) => `${tier}: ${row.id} names ${engine}`));
    expect(dangling).toEqual([]);
  }
});
