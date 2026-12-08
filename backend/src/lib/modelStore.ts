import { eq } from "drizzle-orm";
import { db, sqlite } from "@/db";
import { meta, models } from "@/db/schema";
import { downloadUrl, DownloadVerificationError, sha256OfFile, type DownloadOptions } from "@/lib/download";
import { dataDir, modelsDir } from "@/lib/paths";
import { hfUrl } from "@/lib/hf";
import type { RoleId } from "@/roles";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "@/lib/fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { extractArchive } from "@maipai/core/src/archive";
import { z } from "zod";
import { emit } from "@/lib/events";
import { hfHubRoot, modelManifestRoot } from "@/lib/store/layout";
import { readModelManifest, removeModelManifest, writeModelManifest } from "@/lib/store/manifests";
import { readHfFile, writeHfFile } from "@/lib/store/hfCache";
import { raise } from "@/lib/health";
import { bumpStackGeneration } from "@/lib/stackGeneration";
import { releaseSplashLayoutFor } from "@/lib/splashStore";
import { isRetiredModelId } from "@/lib/retiredModels";
import { diskIdOfPath, isManagedModelPath } from "@/lib/disks";

export const ModelSourceSchema = z.enum(["catalog", "huggingface", "lm-studio"]);

// This is intentionally a small boundary around the record. Catalog package
// manifests and Hugging Face metadata can grow without changing the DB shape.
export interface ModelRecord {
  id: string;
  roles: RoleId[];
  source: z.infer<typeof ModelSourceSchema>;
  provenance: Record<string, unknown>;
  revision: string;
  sha256: string | null;
  sizeBytes: number | null;
  licence: string | null;
  engineRequirements: Record<string, unknown>;
  installedAt: string | null;
  verifiedAt: string | null;
  hostIdentity: Record<string, unknown> | null;
  firstBootAt: string;
  modelPath: string | null;
  diskId: string | null;
  measuredFootprintBytes: number | null;
  measuredContextLength: number | null;
}

export interface ModelRecordInput {
  id: string;
  roles: RoleId[];
  source: z.infer<typeof ModelSourceSchema>;
  provenance: Record<string, unknown>;
  revision: string;
  sha256?: string | null;
  sizeBytes?: number | null;
  licence?: string | null;
  engineRequirements?: Record<string, unknown>;
  installedAt?: string | null;
  verifiedAt?: string | null;
  hostIdentity?: Record<string, unknown> | null;
  modelPath?: string | null;
  diskId?: string | null;
  measuredFootprintBytes?: number | null;
  measuredContextLength?: number | null;
}

export interface DownloadModelOptions {
  destination: string;
  download?: typeof downloadUrl;
  onProgress?: DownloadOptions["onProgress"];
  signal?: AbortSignal;
  now?: () => string;
}

export interface CatalogModelLike {
  id: string;
  role: RoleId;
  repo?: string;
  license?: string;
  revision?: string;
  engine?: string;
  modeVerdict?: "pending" | "offer" | "offer_with_limits" | "do_not_offer";
  sizing?: unknown;
  /** A piece the role's engine loads beside its model (the `stt` voice
   * activity detector), never a model a person selects. */
  component?: string;
  /** The ids of the component pins that install and remove together with
   * this model whatever engine they are for (the coding model's Splash
   * draft, CODE-STACK-01 S5a); the projector keeps its own `imageInput`. */
  companions?: string[];
  /** Catalog component ids that replace this model after they are ready. */
  superseded_by?: string[];
  /** `archive`: the download is a tar or zip package extracted next to
   * itself; `modelPath` is the extracted directory. `hub_file`: the file
   * is placed in the Stack's Hugging Face hub cache at the record's
   * repo and revision under this path, where an engine that reads the
   * hub finds it; `modelPath` is that snapshot path. */
  download?: {
    url: string; sha256: string; approx_bytes: number; archive?: boolean; hub_file?: string;
    /** Resolve this optional gated artifact into a model pack's folder after verifying HF's LFS ETag. */
    verifyHfEtag?: boolean;
    installInto?: { model: string; path: string };
    /** A model that is a directory of files (an MLX model): every file
     * by path, size and sha256, downloaded beside the first into
     * `directory`, which becomes `modelPath`; `url` and `sha256` are the
     * weights file's, and the other files resolve from the same base. */
    directory?: string;
    files?: Array<{ path: string; sha256: string; bytes: number }>;
  };
  /** Recorded on the pin by a bench (STACK-74), with a sanitized hardware
   * line, never a hostname: the inventory prints these, and only these. */
  measured?: { footprintBytes: number; contextLength: number; hardware: string };
  /** VISION-01b, the spec's ModelCapabilities.image_input: present only
   * on a model proven to read pictures, naming the id of the projector
   * component pinned beside it. Picture support follows this field,
   * never a model id. */
  imageInput?: { projector: string };
  /** A launch the role needs regardless of the chat settings: the vision
   * role's short context; the most tokens one picture may take in a model
   * that reads pictures (llama-server's --image-max-tokens, VISION-02b);
   * the chat-template variables the record pins (llama-server's
   * --chat-template-kwargs: a model's reasoning strength). A request's own chat_template_kwargs win key by key. */
  launch?: { contextLength?: number; imageMaxTokens?: number; chatTemplateKwargs?: Record<string, string>; readsPictures?: boolean; extraEngineArgs?: string[]; kvBytesPerToken?: number; servesCoding?: boolean };
  /** Sampling defaults from the model's own card, with the source named;
   * a request's own values win. */
  sampling?: { temperature?: number; top_p?: number; top_k?: number; presence_penalty?: number; source: string };
}

export interface HuggingFaceModelInput {
  id: string;
  roles: RoleId[];
  repo: string;
  revision: string;
  url?: string;
  sha256?: string | null;
  sizeBytes?: number | null;
  licence?: string | null;
  engineRequirements?: Record<string, unknown>;
}

export class ProvenanceIncompleteError extends Error {
  readonly missing: string[];

  constructor(missing: string[]) {
    super(`Model provenance is incomplete: missing ${missing.join(", ")}.`);
    this.name = "ProvenanceIncompleteError";
    this.missing = missing;
  }
}

function json(value: unknown): string {
  return JSON.stringify(value);
}

function parseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function toRecord(row: typeof models.$inferSelect): ModelRecord {
  return {
    id: row.id,
    roles: parseJson<RoleId[]>(row.roles, []),
    source: ModelSourceSchema.parse(row.source),
    provenance: parseJson<Record<string, unknown>>(row.provenance, {}),
    revision: row.revision,
    sha256: row.sha256,
    sizeBytes: row.sizeBytes,
    licence: row.licence,
    engineRequirements: parseJson<Record<string, unknown>>(row.engineRequirements, {}),
    installedAt: row.installedAt,
    verifiedAt: row.verifiedAt,
    hostIdentity: row.hostIdentity ? parseJson<Record<string, unknown>>(row.hostIdentity, {}) : null,
    firstBootAt: row.firstBootAt,
    modelPath: row.modelPath,
    diskId: row.diskId,
    measuredFootprintBytes: row.measuredFootprintBytes,
    measuredContextLength: row.measuredContextLength,
  };
}

export function getModel(id: string): ModelRecord | null {
  const row = db.select().from(models).where(eq(models.id, id)).get();
  return row ? toRecord(row) : null;
}

export function listModels(): ModelRecord[] {
  return db.select().from(models).all().map(toRecord);
}

/** The bytes a model's files take: a file's size, or a directory's total. */
function bytesOnDisk(path: string): number {
  const stat = statSync(path);
  return stat.isDirectory() ? readdirSync(path).reduce((sum, name) => sum + bytesOnDisk(join(path, name)), 0) : stat.size;
}

/** Reconcile old records that predate recorded file sizes without treating a
 * missing file as a zero-byte model.  A size that is missing (null) or zero
 * is read from the file on disk and persisted once; STACK-EMBED-02: an
 * installed record with 0 left the fit plan with no size to estimate from. */
export function reconcileModelSize(record: ModelRecord): ModelRecord {
  if ((record.sizeBytes ?? 0) > 0 || !record.modelPath) return record;
  try {
    const sizeBytes = bytesOnDisk(record.modelPath);
    if (sizeBytes <= 0) return record;
    db.update(models).set({ sizeBytes }).where(eq(models.id, record.id)).run();
    return { ...record, sizeBytes };
  } catch {
    return record;
  }
}

/** Runs at every start: fills the size of every installed record that
 * lacks one. Returns how many records changed. */
export function reconcileModelSizes(): number {
  return listModels().filter((record) => (record.sizeBytes ?? 0) <= 0 && reconcileModelSize(record).sizeBytes !== record.sizeBytes).length;
}
reconcileModelSizes();

/** Stores a model's measured process memory (the one definition in
 * `MemoryReader.processMemoryBytes`) at the context it ran with. The
 * column keeps its first name, `measured_footprint_bytes`. */
export function recordMeasuredFootprint(id: string, processBytes: number, contextLength: number): void {
  db.update(models).set({ measuredFootprintBytes: processBytes, measuredContextLength: contextLength }).where(eq(models.id, id)).run();
  markMeasuredMemoryDefinition();
}

/** Which definition the stored measured figures were taken with. Before
 * `process-memory-v2` the macOS figure was the physical footprint alone,
 * which leaves out the weights llama-server memory-maps (the 8B chat
 * stored 3,379,206,840 bytes while about 7.9 GB was resident). */
export const MEASURED_MEMORY_DEFINITION = "process-memory-v2";
const MEASURED_MEMORY_DEFINITION_KEY = "models.measured_memory_definition";

function markMeasuredMemoryDefinition(): void {
  db.insert(meta).values({ key: MEASURED_MEMORY_DEFINITION_KEY, value: MEASURED_MEMORY_DEFINITION }).onConflictDoUpdate({ target: meta.key, set: { value: MEASURED_MEMORY_DEFINITION } }).run();
}

/** Runs at every start. On a store whose figures carry no mark (or an
 * older one), a GGUF model's figure gains its file size, the mapped
 * weights the old figure left out (the 8B chat: 3,379,206,840 +
 * 5,027,783,488 bytes, against 8,382,824,448 read live), so its next
 * admission is close to the truth rather than falling back to the much
 * larger dry run; any other figure is kept (those engines load weights
 * into their own memory, which the footprint already counted). On a
 * marked macOS store, a GGUF figure below its own file size gains it too:
 * this definition's figure holds the mapped weights, so a smaller one was
 * written by an older build after the mark (a rollback; on 2026-10-06 the
 * rolled-back Stack stored 3,406,895,800 bytes for the 8B chat under the
 * mark). Linux's `VmRSS` always counted mapped files, so a Linux figure is
 * never second-guessed. Every figure is measured again at the model's
 * next load. Every new figure writes the mark, so a fresh store holds no
 * mark until its first measurement. */
export function upgradeMeasuredFiguresFromOlderDefinition(platform: NodeJS.Platform = process.platform): number {
  const current = db.select({ value: meta.value }).from(meta).where(eq(meta.key, MEASURED_MEMORY_DEFINITION_KEY)).get()?.value;
  const gguf = "measured_footprint_bytes IS NOT NULL AND size_bytes IS NOT NULL AND lower(model_path) LIKE '%.gguf'";
  if (current === MEASURED_MEMORY_DEFINITION) {
    if (platform !== "darwin") return 0;
    return sqlite.prepare(`UPDATE models SET measured_footprint_bytes = measured_footprint_bytes + size_bytes WHERE ${gguf} AND measured_footprint_bytes < size_bytes`).run().changes;
  }
  const upgraded = sqlite.prepare(`UPDATE models SET measured_footprint_bytes = measured_footprint_bytes + size_bytes WHERE ${gguf}`).run().changes;
  const measured = (sqlite.prepare("SELECT count(*) AS n FROM models WHERE measured_footprint_bytes IS NOT NULL").get() as { n: number }).n;
  if (measured > 0) markMeasuredMemoryDefinition();
  return upgraded;
}
upgradeMeasuredFiguresFromOlderDefinition();

export function isModelSelectable(record: ModelRecord | null): boolean {
  return !!record?.sha256 && !!record.licence && !!record.verifiedAt && !isRetiredModelId(record.id);
}

export function upsertModel(input: ModelRecordInput, now = new Date().toISOString()): ModelRecord {
  const existing = getModel(input.id);
  const carries = (field: keyof ModelRecordInput): boolean => Object.prototype.hasOwnProperty.call(input, field);
  const record: ModelRecord = {
    id: input.id,
    roles: input.roles,
    source: input.source,
    provenance: input.provenance,
    revision: input.revision,
    sha256: input.sha256 ?? null,
    sizeBytes: input.sizeBytes ?? null,
    licence: input.licence ?? null,
    engineRequirements: input.engineRequirements ?? {},
    installedAt: carries("installedAt") ? input.installedAt ?? null : existing?.installedAt ?? null,
    verifiedAt: carries("verifiedAt") ? input.verifiedAt ?? null : existing?.verifiedAt ?? null,
    hostIdentity: input.hostIdentity ?? null,
    firstBootAt: existing?.firstBootAt ?? now,
    modelPath: carries("modelPath") ? input.modelPath ?? null : existing?.modelPath ?? null,
    diskId: carries("diskId") ? input.diskId ?? null : carries("modelPath") && input.modelPath ? diskIdOfPath(input.modelPath) : existing?.diskId ?? null,
    measuredFootprintBytes: carries("measuredFootprintBytes") ? input.measuredFootprintBytes ?? null : existing?.measuredFootprintBytes ?? null,
    measuredContextLength: carries("measuredContextLength") ? input.measuredContextLength ?? null : existing?.measuredContextLength ?? null,
  };
  db.insert(models).values({
    id: record.id,
    roles: json(record.roles),
    source: record.source,
    provenance: json(record.provenance),
    revision: record.revision,
    sha256: record.sha256,
    sizeBytes: record.sizeBytes,
    licence: record.licence,
    engineRequirements: json(record.engineRequirements),
    installedAt: record.installedAt,
    verifiedAt: record.verifiedAt,
    hostIdentity: record.hostIdentity ? json(record.hostIdentity) : null,
    firstBootAt: record.firstBootAt,
    modelPath: record.modelPath,
    diskId: record.diskId,
    measuredFootprintBytes: record.measuredFootprintBytes,
    measuredContextLength: record.measuredContextLength,
  }).onConflictDoUpdate({
    target: models.id,
    set: {
      roles: json(record.roles),
      source: record.source,
      provenance: json(record.provenance),
      revision: record.revision,
      sha256: record.sha256,
      sizeBytes: record.sizeBytes,
      licence: record.licence,
      engineRequirements: json(record.engineRequirements),
      installedAt: record.installedAt,
      verifiedAt: record.verifiedAt,
      hostIdentity: record.hostIdentity ? json(record.hostIdentity) : null,
      modelPath: record.modelPath,
      diskId: record.diskId,
      measuredFootprintBytes: record.measuredFootprintBytes,
      measuredContextLength: record.measuredContextLength,
    },
  }).run();
  return record;
}

export function registerCatalogModel(model: CatalogModelLike, now = new Date().toISOString()): ModelRecord {
  if (isRetiredModelId(model.id)) throw new Error(`Model ${model.id} was retired and is no longer installed by the Stack.`);
  if (!model.revision && !model.download?.url) throw new Error(`Catalog model ${model.id} has no revision`);
  const revision = model.revision ?? new URL(model.download!.url).pathname.match(/\/resolve\/([^/]+)/)?.[1] ?? "catalog";
  const provenance: Record<string, unknown> = { package: `model:${model.id}`, catalogId: model.id };
  if (model.repo) provenance.repo = model.repo;
  return upsertModel({
    id: model.id,
    roles: [model.role],
    source: "catalog",
    provenance,
    revision,
    sha256: model.download?.verifyHfEtag ? null : model.download?.sha256 ?? null,
    sizeBytes: model.download?.approx_bytes ?? null,
    licence: model.license ?? null,
    engineRequirements: { engine: model.engine ?? null, sizing: model.sizing ?? null, ...(model.component ? { component: model.component } : {}), ...(model.imageInput ? { imageInput: model.imageInput } : {}), ...(model.launch ? { launch: model.launch } : {}), ...(model.sampling ? { sampling: model.sampling } : {}), ...(model.imageInput && model.measured ? { measured: model.measured } : {}) },
  }, now);
}

/** `sherpa-onnx-moonshine-tiny-en-int8.tar.bz2` extracts to
 * `sherpa-onnx-moonshine-tiny-en-int8/`, so the identity headers name
 * the package the way upstream does. */
export function packageDirectoryName(archivePath: string): string {
  const name = basename(archivePath);
  const stripped = name.replace(/\.(tar\.(gz|bz2|xz)|tgz|tar|zip)$/i, "");
  // An archive whose name has no extension to strip still extracts
  // beside itself, never over itself.
  return stripped === name ? `${name}.extracted` : stripped;
}

/** VISION-03f: what a pin declares about a file (its component kind,
 * picture input with the projector's id, its own launch settings, its
 * card's sampling) is copied onto an installed record of that exact file
 * (same id, revision and sha256). A record installed before the pin
 * declared them (a picture reader installed before its
 * projector was pinned) would otherwise stay text-only forever: the
 * install plan skips an installed model, so nothing else re-registers it.
 * Only the four declared fields are written, only when they differ, and
 * only for the same bytes; nothing else on the record changes. Returns
 * the ids it updated. */
export function reconcilePinDeclarations(pins: readonly CatalogModelLike[], now = new Date().toISOString()): string[] {
  const updated: string[] = [];
  for (const pin of pins) {
    const sha = pin.download?.sha256?.toLowerCase();
    const record = getModel(pin.id);
    if (!record || !sha || record.sha256?.toLowerCase() !== sha || record.revision !== pin.revision) continue;
    const declared: Record<string, unknown> = {};
    if (pin.component) declared.component = pin.component;
    if (pin.imageInput) declared.imageInput = pin.imageInput;
    if (pin.launch) declared.launch = pin.launch;
    if (pin.sampling) declared.sampling = pin.sampling;
    const differs = Object.entries(declared).some(([key, value]) => JSON.stringify(record.engineRequirements[key]) !== JSON.stringify(value));
    if (!differs) continue;
    upsertModel({ ...record, engineRequirements: { ...record.engineRequirements, ...declared } }, now);
    updated.push(pin.id);
  }
  return updated;
}

/** A record that is a component of a role's engine, not a model. */
export function isComponent(record: ModelRecord): boolean {
  return typeof record.engineRequirements.component === "string";
}

export async function installCatalogModel(model: CatalogModelLike, options: DownloadModelOptions): Promise<ModelRecord> {
  const registered = registerCatalogModel(model, options.now?.() ?? new Date().toISOString());
  return installRegisteredModel(registered, model.download, options);
}

export async function installHuggingFaceModel(input: HuggingFaceModelInput, options: DownloadModelOptions): Promise<ModelRecord> {
  const registered = upsertModel({
    id: input.id,
    roles: input.roles,
    source: "huggingface",
    provenance: { repo: input.repo, revision: input.revision },
    revision: input.revision,
    sha256: input.sha256 ?? null,
    sizeBytes: input.sizeBytes ?? null,
    licence: input.licence ?? null,
    engineRequirements: input.engineRequirements,
  }, options.now?.() ?? new Date().toISOString());
  const installed = await installRegisteredModel(registered, {
    url: input.url ?? hfUrl(`${input.repo}/resolve/${input.revision}/${basename(options.destination)}`),
    sha256: input.sha256 ?? "",
    approx_bytes: input.sizeBytes ?? 0,
  }, options);
  const cached = await writeHfFile({ repo: input.repo, revision: input.revision, filePath: basename(options.destination), sourcePath: options.destination, digest: installed.sha256 ?? undefined });
  return upsertModel({ ...installed, modelPath: cached.path }, new Date().toISOString());
}

async function installRegisteredModel(
  record: ModelRecord,
  download: NonNullable<CatalogModelLike["download"]> | undefined,
  options: DownloadModelOptions,
): Promise<ModelRecord> {
  const missing = [
    ...(!download || (!download.sha256 && !download.verifyHfEtag) || (!download.verifyHfEtag && !record.sha256) ? ["sha256"] : []),
    ...(!record.licence ? ["licence"] : []),
  ];
  if (missing.length > 0) throw new ProvenanceIncompleteError(missing);
  const verifiedDownload = download!;
  const destination = options.destination;
  const hubRepo = typeof record.provenance.repo === "string" ? record.provenance.repo : null;
  if (verifiedDownload.hub_file && !hubRepo) throw new Error(`Model ${record.id} names a hub file but no repository.`);
  if (verifiedDownload.hub_file && verifiedDownload.files) throw new Error(`Model ${record.id} cannot be both a hub file and a directory of files.`);
  // A directory model names both its directory and its files, or neither: half of the shape would install one lone file.
  if (!!verifiedDownload.files !== !!verifiedDownload.directory) throw new Error(`Model ${record.id} names ${verifiedDownload.files ? "files without a directory" : "a directory without its files"}.`);
  // A hub file already in the cache at the pinned digest is the install;
  // nothing is fetched twice.
  const cachedHubFile = verifiedDownload.hub_file && hubRepo ? await readHfFile(hubRepo, record.revision, verifiedDownload.hub_file) : null;
  const alreadyCached = cachedHubFile?.digest === verifiedDownload.sha256.toLowerCase();
  mkdirSync(join(destination, ".."), { recursive: true });
  const downloader = options.download ?? downloadUrl;
  // A directory model's weights, once placed in the directory at the
  // pinned digest, are the install: a re-install verifies them there
  // and fetches only what is missing, as the archive beside a package.
  const directory = verifiedDownload.files && verifiedDownload.directory ? resolve(dirname(destination), verifiedDownload.directory) : null;
  // The directory is the model's own, under its store path, whatever the index says: a remove sweeps it.
  if (directory && (!directory.startsWith(resolve(dirname(destination)) + sep) || directory.includes(sep, resolve(dirname(destination)).length + 1))) throw new Error(`Model ${record.id} names a directory outside its own: ${verifiedDownload.directory}`);
  // The URL's path names the weights file among the pinned ones (a
  // query string such as Hugging Face's `?download=true` is not the name).
  const urlPath = (url: string): string => { try { return new URL(url).pathname; } catch { return url; } };
  const weights = directory ? verifiedDownload.files!.find((file) => urlPath(verifiedDownload.url).endsWith(`/${file.path}`)) ?? null : null;
  if (directory && !weights) throw new Error(`Model ${record.id} is a directory of pinned files and the URL names none of them.`);
  const placedWeights = directory && weights ? join(directory, weights.path) : null;
  const placedDigest = placedWeights && existsSync(placedWeights) ? await sha256OfFile(placedWeights) : null;
  const alreadyPlaced = placedDigest === verifiedDownload.sha256.toLowerCase();
  // Progress for a directory model counts every file, the weights first.
  const directoryTotal = directory ? verifiedDownload.files!.reduce((sum, file) => sum + file.bytes, 0) : 0;
  if (!alreadyCached && !alreadyPlaced) {
    if (existsSync(destination)) {
      const actual = await sha256OfFile(destination);
      if (actual !== verifiedDownload.sha256.toLowerCase()) rmSync(destination, { force: true });
    }
    const downloadOptions: DownloadOptions = {
      ...(verifiedDownload.verifyHfEtag ? { expectedSha256FromHfEtag: true } : { expectedSha256: verifiedDownload.sha256 }),
      ...(verifiedDownload.verifyHfEtag ? { expectedBytes: verifiedDownload.approx_bytes } : {}),
      onProgress: directory ? (progress) => options.onProgress?.({ ...progress, totalBytes: directoryTotal, itemId: weights!.path, itemLabel: weights!.path, itemCompletedBytes: progress.completedBytes, itemTotalBytes: weights!.bytes }) : options.onProgress,
      signal: options.signal,
    };
    await downloader(verifiedDownload.url, destination, downloadOptions);
  }
  const actual = alreadyCached ? cachedHubFile!.digest : alreadyPlaced ? placedDigest! : await sha256OfFile(destination);
  if (!verifiedDownload.verifyHfEtag && actual !== verifiedDownload.sha256.toLowerCase()) {
    rmSync(destination, { force: true });
    raise({ code: "stored-blob-checksum-mismatch", severity: "error", title: "A model checksum did not match", text: `The downloaded bytes for ${record.id} failed verification.`, cause: "The file digest differed from its recorded SHA-256.", fix: { label: "Download again", action: "retry_download" } });
    throw new DownloadVerificationError(`Model failed checksum verification`);
  }
  // A package extracts beside its archive into a directory named after
  // it; the archive stays so a re-install verifies instead of fetching.
  let modelPath = destination;
  if (verifiedDownload.archive) {
    modelPath = join(dirname(destination), packageDirectoryName(destination));
    rmSync(modelPath, { recursive: true, force: true });
    await extractArchive(destination, modelPath);
  } else if (verifiedDownload.hub_file) {
    // Moved into the hub cache, held once; the snapshot path is the model path.
    modelPath = alreadyCached ? cachedHubFile!.path : (await writeHfFile({ repo: hubRepo!, revision: record.revision, filePath: verifiedDownload.hub_file, sourcePath: destination, digest: actual, move: true })).path;
  }
  // A directory model: the other files land beside the weights, each
  // verified, and the directory is the model path.
  const fileBlobs: Array<{ digest: string; sizeBytes: number; path: string }> = [];
  if (directory && verifiedDownload.files) {
    mkdirSync(directory, { recursive: true });
    // Every file's path is relative to the repository root, not to the weights' folder: the base is the URL with the weights'
    // own relative path taken off its end (MUSIC-GEN-06: ACE-Step's weights sit in a subfolder beside sibling folders, and
    // a base cut at the weights' folder asked for `acestep-v15-turbo/Qwen3-Embedding-0.6B/...`, a 404).
    const path = urlPath(verifiedDownload.url);
    const rootLength = path.endsWith(`/${weights!.path}`) ? path.length - weights!.path.length : path.lastIndexOf("/") + 1;
    const base = verifiedDownload.url.slice(0, verifiedDownload.url.indexOf(path) + rootLength);
    if (placedWeights && !alreadyPlaced) { mkdirSync(dirname(placedWeights), { recursive: true }); renameSync(destination, placedWeights); }
    let landed = weights?.bytes ?? 0;
    for (const file of verifiedDownload.files) {
      const target = resolve(directory, file.path);
      // A pinned path stays inside the model's directory, whatever the index says.
      if (!target.startsWith(resolve(directory) + sep)) throw new Error(`Model ${record.id} pins a file outside its directory: ${file.path}`);
      mkdirSync(dirname(target), { recursive: true });
      // The weights are the blob just verified; its digest is the one checked.
      if (weights && file.path === weights.path) { fileBlobs.push({ digest: actual, sizeBytes: file.bytes, path: target }); continue; }
      if (!existsSync(target) || (await sha256OfFile(target)) !== file.sha256.toLowerCase()) {
        rmSync(target, { force: true });
        const before = landed;
        await downloader(`${base}${file.path}`, target, { expectedSha256: file.sha256, signal: options.signal, onProgress: (progress) => options.onProgress?.({ ...progress, completedBytes: before + progress.completedBytes, totalBytes: directoryTotal, itemId: file.path, itemLabel: file.path, itemCompletedBytes: progress.completedBytes, itemTotalBytes: file.bytes }) });
      }
      const digest = await sha256OfFile(target);
      if (digest !== file.sha256.toLowerCase()) {
        rmSync(target, { force: true });
        raise({ code: "stored-blob-checksum-mismatch", severity: "error", title: "A model checksum did not match", text: `The downloaded ${file.path} for ${record.id} failed verification.`, cause: "The file digest differed from its recorded SHA-256.", fix: { label: "Download again", action: "retry_download" } });
        throw new DownloadVerificationError(`${file.path} failed checksum verification`);
      }
      landed += file.bytes;
      fileBlobs.push({ digest, sizeBytes: file.bytes, path: target });
    }
    modelPath = directory;
  }
  const now = options.now?.() ?? new Date().toISOString();
  const current = getModel(record.id) ?? record;
  // The size is the catalog's figure when it gave one, else what is really
  // on disk, so no installed record keeps 0 bytes (STACK-EMBED-02).
  const sizeBytes = (current.sizeBytes ?? 0) > 0 ? current.sizeBytes : (() => { try { return bytesOnDisk(modelPath); } catch { return current.sizeBytes; } })();
  const installed = upsertModel({
    ...current,
    sha256: actual,
    sizeBytes,
    installedAt: now,
    verifiedAt: now,
    modelPath,
  }, now);
  // The blob the manifest names is the file that is really there: the
  // archive beside a package, the hub blob for a hub file.
  const blobPath = fileBlobs.length ? modelPath : verifiedDownload.hub_file ? modelPath : destination;
  const blobs = fileBlobs.length ? fileBlobs : [{ digest: installed.sha256 ?? actual, sizeBytes: statSync(blobPath).size, path: blobPath }];
  writeModelManifest({
    kind: "model",
    id: installed.id,
    source: installed.source,
    sourcePath: blobPath,
    repo: typeof installed.provenance.repo === "string" ? installed.provenance.repo : undefined,
    revision: installed.revision,
    roles: installed.roles,
    blobs,
    sizeBytes: blobs.reduce((sum, blob) => sum + blob.sizeBytes, 0),
    createdAt: installed.installedAt ?? now,
  });
  emit({ id: "model.installed", data: { model: installed.id, path: installed.modelPath } });
  bumpStackGeneration(`model ${installed.id} installed`);
  return installed;
}

/** The store's own subdirectories (the hub cache, the manifests) are
 * never a model's own directory, whatever a record's id says. */
function isStoreFixedDir(path: string): boolean {
  const target = resolve(path);
  return [hfHubRoot, modelManifestRoot].some((fixed) => target === resolve(fixed) || target.startsWith(resolve(fixed) + sep));
}

/** A model id names its directory under the store, so it is one path
 * segment that is not one of the store's own. */
export function refuseUnsafeModelId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id === "." || id === "..") throw new Error(`Model id ${JSON.stringify(id)} is not a plain name.`);
  if (isStoreFixedDir(join(modelsDir, id))) throw new Error(`Model id ${id} is a directory the store keeps for itself.`);
}

export function removeModel(id: string): boolean {
  const model = getModel(id);
  if (!model) return false;
  // A package is a directory beside its archive; both go, the manifest
  // last so a failure here leaves the record findable.
  const archive = readModelManifest(id)?.blobs[0]?.path;
  if (model.modelPath && isManagedModelPath(model.modelPath) && existsSync(model.modelPath)) rmSync(model.modelPath, { recursive: true, force: true });
  if (archive && isManagedModelPath(archive) && archive !== model.modelPath && existsSync(archive)) rmSync(archive, { force: true });
  // The model's own directory under the store (a directory model whose
  // install stopped after the weights were placed, a download that
  // never verified) goes with the record; a hub-cache path is not here.
  const own = join(modelsDir, id);
  if (existsSync(own) && !isStoreFixedDir(own) && realpathSync(own).startsWith(realpathSync(modelsDir) + sep)) rmSync(own, { recursive: true, force: true });
  removeModelManifest(id);
  db.delete(models).where(eq(models.id, id)).run();
  // The coding model and its Splash draft are hardlinked into Splash's own hub cache (CODE-STACK-01 S5a); removing either removes the layout, or the disk would not be freed.
  releaseSplashLayoutFor(id);
  emit({ id: "model.installed", data: { model: id, removed: true } });
  bumpStackGeneration(`model ${id} removed`);
  return true;
}

/** Stage a set of records' owned files before deleting any record, so a
 * filesystem failure can restore the files and leave the database intact. */
export function removeModelsAtomically(ids: string[]): boolean {
  const present = [...new Set(ids)].map((id) => getModel(id)).filter((model): model is ModelRecord => !!model);
  const staged: Array<{ original: string; parked: string }> = [];
  const token = `tidy-${process.pid}-${Date.now()}`;
  try {
    for (const model of present) {
      const archive = readModelManifest(model.id)?.blobs[0]?.path;
      const paths = [model.modelPath, archive, join(modelsDir, model.id)].filter((path): path is string => !!path && isManagedModelPath(path) && existsSync(path));
      const uniquePaths = [...new Set(paths)].sort((a, b) => a.length - b.length).filter((path, index, all) => !all.slice(0, index).some((parent) => path.startsWith(parent + sep)));
      for (const path of uniquePaths) {
        if (isStoreFixedDir(path) || !isManagedModelPath(realpathSync(path))) continue;
        const parked = `${path}.${token}.removing`;
        renameSync(path, parked);
        staged.push({ original: path, parked });
      }
    }
    for (const item of staged) rmSync(item.parked, { recursive: true, force: false });
    for (const model of present) {
      removeModelManifest(model.id);
      db.delete(models).where(eq(models.id, model.id)).run();
      releaseSplashLayoutFor(model.id);
      emit({ id: "model.installed", data: { model: model.id, removed: true } });
      bumpStackGeneration(`model ${model.id} removed`);
    }
    return present.length > 0;
  } catch (error) {
    for (const item of staged.reverse()) {
      try { if (existsSync(item.parked)) renameSync(item.parked, item.original); } catch { /* preserve the original failure */ }
    }
    throw error;
  }
}

/** The one place a test may empty the models table: only a scratch data
 * directory, under the OS temp dir or the suite's own `backend/data-test/`
 * (issue #7), never a real one. */
export function isScratchDataDir(dir: string): boolean {
  const real = realpathSync(dir);
  const scratch = resolve(import.meta.dir, "..", "..", "data-test");
  const within = (root: string) => real === root || real.startsWith(root + sep);
  return within(realpathSync(tmpdir())) || within(existsSync(scratch) ? realpathSync(scratch) : scratch);
}

export function clearModelsForTests(): void {
  if (!isScratchDataDir(dataDir)) {
    throw new Error("clearModelsForTests refused: data dir is not a scratch directory (the OS temp dir or backend/data-test/)");
  }
  for (const model of listModels()) removeModelManifest(model.id);
  sqlite.exec("DELETE FROM models");
}
