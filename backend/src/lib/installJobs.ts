// One way to install a pinned model as a job (progress on the event feed,
// the install strip in Home): the pull route and the repair of a missing
// declared part (VISION-03g) both start it. A projector that finishes
// installing restarts a chat process that started without it.
import { existsSync } from "@/lib/fs";
import { readdirSync, rmSync, statSync } from "@/lib/fs";
import { basename, dirname, join } from "node:path";
import { createJob, finishJob, getJob, jobSignal, registerPausableJob, updateJob } from "@/lib/jobs";
import { raise, resolve as resolveHealth } from "@/lib/health";
import { getModel, installCatalogModel, isModelSelectable, reconcilePinDeclarations, type CatalogModelLike, type DownloadModelOptions } from "@/lib/modelStore";
import { STACK_MODELS, STACK_STEMS_MODELS } from "@/lib/modelCatalog";
import { modelsRootFor } from "@/lib/disks";
import { restartForNewChatEngine, restartForNewProjector } from "@/lib/supervisor";
import { prepareSplashModel, splashLocalEntry } from "@/lib/splashStore";
import { warmUp } from "@/lib/warmup";
import { clearGated, gatedError, NEEDS_TOKEN, noteGated } from "@/lib/gatedDownloads";
import { diskAdmission, DiskRefusalError } from "@/lib/diskState";
import type { buildDiskPlan as BuildDiskPlan } from "@/lib/diskPlan";
import type { PROFILE_TIERS as ProfileTiers } from "@/profiles";
import type { RoleId } from "@/roles";

type Pin = CatalogModelLike & { download: NonNullable<CatalogModelLike["download"]> };

/** What an install is for, in words the install strip can show. A role that
 * is already serving keeps serving while this downloads. */
export function installPurpose(model: Pick<CatalogModelLike, "engine" | "component">): string {
  if (model.component === "projector") return "picture reading for chat";
  if (model.engine === "omlx") return "faster chat engine";
  return "model upgrade";
}

export const MISSING_PART_CODE = (id: string): string => `model-part-missing.${id}`;

/** Starts the install job for a pin. `done` settles when the install ends. */
export async function startModelInstall(model: Pin, role: RoleId, download?: DownloadModelOptions["download"], diskId: string | null = null): Promise<{ job: string; done: Promise<void> }> {
  // Loaded on first use: a static import of the disk plan pulls the model catalog and speech voices into this module's load order and
  // breaks their initialisation (gen:components-doc failed with a use-before-init error).
  const { buildDiskPlan } = require("@/lib/diskPlan") as { buildDiskPlan: typeof BuildDiskPlan };
  const { PROFILE_TIERS } = require("@/profiles") as { PROFILE_TIERS: typeof ProfileTiers };
  const row = PROFILE_TIERS.flatMap((tier) => buildDiskPlan(tier).rows).find((candidate) => candidate.model_ids.includes(model.id));
  const need = row ? row.download_bytes + row.installed_bytes + row.peak_temp_bytes : model.download.approx_bytes * 3;
  const admission = await diskAdmission(need);
  if (!admission.ok) throw new DiskRefusalError(admission.reason);
  // One directory per model id: two pins whose URLs end in the same file name never share a path.
  const destination = join(modelsRootFor(diskId), model.id, basename(new URL(model.download.url).pathname) || `${model.id}.gguf`);
  const items = model.download.files?.map((file) => ({ id: file.path, label: file.path, completedBytes: 0, totalBytes: file.bytes, state: "queued" as const })) ?? [{ id: basename(destination), label: basename(destination), completedBytes: 0, totalBytes: model.download.approx_bytes, state: "queued" as const }];
  clearGated(model.id);
  const job = createJob({ kind: "model.install", role, totalBytes: items.reduce((sum, item) => sum + item.totalBytes, 0), items, status: "downloading", input: { model: model.id, purpose: installPurpose(model) } });
  const run = (): Promise<void> => { const signal = jobSignal(job.id); return installCatalogModel(model, { destination, download, signal, onProgress: (progress) => {
    const itemId = progress.itemId;
    const nextItems = getJob(job.id)?.items?.map((item) => item.id !== itemId ? item : { ...item, completedBytes: progress.itemCompletedBytes ?? progress.completedBytes, totalBytes: progress.itemTotalBytes ?? item.totalBytes, state: progress.itemState ?? "running" });
    const state = progress.itemState === "stalled" ? "stalled" : "running";
    updateJob(job.id, { completedBytes: progress.completedBytes, totalBytes: progress.totalBytes || model.download.approx_bytes, ...(progress.bytesPerSecond === undefined ? {} : { bytesPerSecond: progress.bytesPerSecond }), ...(nextItems ? { items: nextItems } : {}), state, status: progress.status });
  } })
    .then(async (installed) => {
      finishJob(job.id, { ok: true, result: { model: installed.id } });
      if (installed.engineRequirements.component === "projector") {
        try { reconcilePinDeclarations([...STACK_MODELS, ...STACK_STEMS_MODELS]); await restartForNewProjector(); } catch { /* a restart that fails leaves chat serving; the next start loads it */ }
      }
      // An oMLX model that finishes installing moves an idle llama-server chat onto it once its environment is built too (ENGINE-MLX-01).
      if (installed.engineRequirements.engine === "omlx") await restartForNewChatEngine().catch(() => false);
      // The Splash chat model and its draft install as two pulls: once both are on disk Splash prepares its model folder (a failure here is not fatal, the launch prepares it again and says why if it cannot).
      const splashLocal = splashLocalEntry(installed.id);
      if (splashLocal && onDisk(splashLocal.pin.id) && onDisk(splashLocal.draftPin.id)) await prepareSplashModel(splashLocal.pin.id).catch(() => false);
      await warmUp("model-install").catch(() => {});
    })
    .catch((error) => {
      if (signal?.aborted) return; // paused or stopped: the job record already says so, and a resumed job must not be failed by its old run
      const gated = gatedError(error);
      if (!gated) { finishJob(job.id, { ok: false, reason: error instanceof Error ? error.message : String(error) }); return; }
      finishJob(job.id, { ok: false, reason: gated.message, status: NEEDS_TOKEN, result: { code: NEEDS_TOKEN, model: model.id, host: gated.host, message: gated.message } });
      noteGated(model.id, model.id, gated, () => startModelInstall(model, role, download, diskId));
    })
    .then(() => undefined); };
  // Pause aborts the transfer and keeps the .part file; Resume re-runs the same install on the same job, and the download continues from the partial file with a range request. Stop removes the partial files.
  registerPausableJob(job.id, { resume: () => { void run(); }, discard: () => removePartials(dirname(destination)) });
  const done = run();
  return { job: job.id, done };
}

function onDisk(id: string): boolean {
  const record = getModel(id);
  return !!record && isModelSelectable(record) && !!record.modelPath && existsSync(record.modelPath);
}

/** The projectors that an installed model declares and that are not on
 * disk: the upgrade case (VISION-03g), since the install plan only ran in
 * the setup wizard. A model that is not installed brings its own parts
 * when it is installed. */
export function missingDeclaredParts(pins: readonly CatalogModelLike[] = [...STACK_MODELS, ...STACK_STEMS_MODELS]): Pin[] {
  const missing: Pin[] = [];
  for (const pin of pins) {
    if (!pin.imageInput || !onDisk(pin.id)) continue;
    const part = pins.find((candidate) => candidate.id === pin.imageInput!.projector);
    if (part?.download?.url && part.download.sha256 && !onDisk(part.id) && !missing.some((m) => m.id === part.id)) missing.push(part as Pin);
  }
  return missing;
}

/** Pulls each missing declared part with progress, and raises a Repairs
 * item when it cannot (offline, a bad checksum); the item clears when the
 * part installs. Never throws: a missing picture reader never stops chat. */
export async function pullMissingDeclaredParts(pins: readonly CatalogModelLike[] = [...STACK_MODELS, ...STACK_STEMS_MODELS], download?: DownloadModelOptions["download"]): Promise<string[]> {
  const started: string[] = [];
  for (const part of missingDeclaredParts(pins)) {
    const code = MISSING_PART_CODE(part.id);
    started.push(part.id);
    try {
      const { done } = await startModelInstall(part, part.role, download);
      await done;
      if (onDisk(part.id)) resolveHealth(code);
      else raise({ code, severity: "warning", title: "Chat cannot read pictures yet", text: `The picture reader (${part.id}) could not be downloaded, so chat answers text only.`, cause: "The download did not finish.", fix: { label: "Try again", action: "retry_download" } });
    } catch (error) {
      raise({ code, severity: "warning", title: "Chat cannot read pictures yet", text: `The picture reader (${part.id}) could not be downloaded, so chat answers text only.`, cause: error instanceof Error ? error.message : "The download did not finish.", fix: { label: "Try again", action: "retry_download" } });
    }
  }
  return started;
}

/** Removes the unfinished `.part` files under a model's folder (a stopped download leaves no half files behind). */
function removePartials(dir: string): void {
  let names: string[];
  try { names = readdirSync(dir, { recursive: true }) as string[]; } catch { return; }
  for (const name of names) {
    if (!name.endsWith(".part")) continue;
    try { if (statSync(join(dir, name)).isFile()) rmSync(join(dir, name), { force: true }); } catch { /* already gone */ }
  }
}
