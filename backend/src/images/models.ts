// IMGGEN-STACK-01: which picture models this Stack knows, how each is run, and
// what each costs. A "family" is one pinned set of weights (a primary record
// plus the component records mflux reads beside it, see lib/modelCatalog.ts).
// Quantization is decided here from the tier, never by the caller: Klein 4B
// runs 8-bit (4-bit on a 32 GB computer), Z-Image-Turbo 8-bit, and a reference
// edit runs the same Klein weights at bf16 (8-bit left a plant in the picture
// it was asked to remove). Measured family peaks are the MLX allocations on
// the Studio (M5 Max, 128 GB), plus ten percent. FLUX 3 Klein's 34 GB
// diffusers peak has not been measured with mflux; its governor value is unverified.
import { existsSync } from "@/lib/fs";
import { join } from "node:path";
import { getGovernorStatus } from "@/lib/governor";
import { getModel } from "@/lib/modelStore";
import { partLabel } from "@/lib/partDefs";
import { STACK_IMAGE_ENGINE_MODELS, STACK_IMAGE_H3_MODELS, STACK_IMAGE_ERNIE_ID, STACK_IMAGE_H3_ID, STACK_IMAGE_KLEIN3_ID, STACK_IMAGE_KLEIN_ID, STACK_IMAGE_QWEN_ID, STACK_IMAGE_ZIMAGE_ID, H3_LICENCE, STACK_IMAGE_KLEIN_MODELS, STACK_IMAGE_KLEIN3_MODELS, STACK_IMAGE_ZIMAGE_MODELS, STACK_IMAGE_QWEN_MODELS, STACK_IMAGE_ERNIE_MODELS } from "@/lib/modelCatalog";
import { buildH3ModelsDir } from "@/images/h3Layout";
import { h3GenRoot } from "@/images/h3Engine";
import { IMAGE_LORA_BASES, type ImageLoraBase } from "@/images/loras";
import type { CatalogModelLike } from "@/lib/modelStore";
import { PROFILE_IDS, templateBehavior, SMALLEST_PROFILE } from "@/lib/profileIds";
import { diskIdOfPath, modelsRootFor } from "@/lib/disks";

/** Qwen-Image runs prebuilt 8-bit weights (INSTALL-EVERYTHING-01) and MiniMax H3-Image prebuilt int8 weights (H3-IMAGE-STACK-01); picture styles (LoRAs) are not offered for either yet, so neither is an ImageLoraBase. */
export type ImageFamilyId = ImageLoraBase | typeof STACK_IMAGE_QWEN_ID | typeof STACK_IMAGE_H3_ID | typeof STACK_IMAGE_KLEIN3_ID;

export interface ImageFamily {
  id: ImageFamilyId;
  /** The catalog id of the primary record. */
  catalogId: string;
  label: string;
  licence: string;
  stepsDefault: number;
  stepsMax: number;
  /** Peak bytes the governor holds for one job. */
  peak: { gen8: number; gen4: number; edit: number; /** A family that can stream its weights from disk (MiniMax H3-Image): the peak in that mode, for generating and editing. */ stream?: number };
  /** Added to the peak while LoRAs are applied (unbaked adapters). */
  loraExtraBytes: number;
  edit: boolean;
  /** Tiers that run it. */
  tiers: string[];
  /** The seconds a 1024 x 1024 picture takes warm (measured), for the status route. */
  warmSeconds: number;
  /** The model is known to render prompted words inside the picture. */
  textCapable?: boolean;
  /** Minutes one 1024 x 1024 picture gets before the deadline fires (per extra picture the wall clock scales with the count). */
  deadlineMinutes: number;
  /** Extra minutes allowed for the first request after a worker starts and loads this family's weights. */
  coldStartMinutes?: number;
  /** Whether picture styles (LoRAs) can be applied to this family. */
  acceptsLoras: boolean;
  /** A request that names picture styles is refused outright for this family (422 unsupported_lora). */
  rejectsLoraRequests: boolean;
  /** The pins that install this family. */
  pins: readonly CatalogModelLike[];
  /** Position among the families the install plan route adds when its row is offered; null when the route does not add it. */
  planOrder: number | null;
  /** Whether a generation may start from a given picture (init image). */
  acceptsInitImage: boolean;
  /** The family whose weights do edits for this one; null means the default edit family. */
  editFamily: string | null;
}

const GB = 1_000_000_000;
export const IMAGE_FAMILIES: Record<ImageFamilyId, ImageFamily> = {
  "flux2-klein-4b": { id: "flux2-klein-4b", catalogId: STACK_IMAGE_KLEIN_ID, label: partLabel("flux2-klein-4b"), licence: "Apache-2.0", stepsDefault: 4, stepsMax: 12, peak: { gen8: 15 * GB, gen4: 13 * GB, edit: 18 * GB }, loraExtraBytes: 1 * GB, edit: true, tiers: ["p32", "p64", "p128"], warmSeconds: 4.0, deadlineMinutes: 2, acceptsLoras: true, rejectsLoraRequests: false, pins: STACK_IMAGE_KLEIN_MODELS, planOrder: 0, acceptsInitImage: true, editFamily: null },
  "z-image-turbo": { id: "z-image-turbo", catalogId: STACK_IMAGE_ZIMAGE_ID, label: partLabel("z-image-turbo"), licence: "Apache-2.0", stepsDefault: 9, stepsMax: 20, peak: { gen8: 34 * GB, gen4: 34 * GB, edit: 0 }, loraExtraBytes: 1 * GB, edit: false, tiers: ["p128"], warmSeconds: 12.9, deadlineMinutes: 4, acceptsLoras: true, rejectsLoraRequests: false, pins: STACK_IMAGE_ZIMAGE_MODELS, planOrder: 2, acceptsInitImage: true, editFamily: null },
  "ernie-image-turbo": { id: "ernie-image-turbo", catalogId: STACK_IMAGE_ERNIE_ID, label: partLabel("ernie-image-turbo"), licence: "Apache-2.0", stepsDefault: 8, stepsMax: 20, peak: { gen8: 21 * GB, gen4: 21 * GB, edit: 0 }, loraExtraBytes: 1 * GB, edit: false, tiers: ["p64", "p128"], warmSeconds: 22, deadlineMinutes: 2, acceptsLoras: true, rejectsLoraRequests: false, pins: STACK_IMAGE_ERNIE_MODELS, planOrder: 1, acceptsInitImage: true, editFamily: null },
  [STACK_IMAGE_QWEN_ID]: { id: STACK_IMAGE_QWEN_ID, catalogId: STACK_IMAGE_QWEN_ID, label: partLabel(STACK_IMAGE_QWEN_ID), licence: "Apache-2.0", stepsDefault: 30, stepsMax: 50, peak: { gen8: 41 * GB, gen4: 41 * GB, edit: 0 }, loraExtraBytes: 0, edit: false, tiers: ["p128"], warmSeconds: 190, deadlineMinutes: 8, acceptsLoras: true, rejectsLoraRequests: false, pins: STACK_IMAGE_QWEN_MODELS, planOrder: 3, acceptsInitImage: true, editFamily: null },
  // Studio bakeoff 2026-11-15, 1024 x 1024, 6 steps, no CFG: resident 11 to 15 s and 19.7 GB (whole process tree) plus ten percent; streaming 27 to 33 s and 1.8 GB. Steps are fixed at 6. The streaming figure also holds for edits (not measured apart).
  [STACK_IMAGE_H3_ID]: { id: STACK_IMAGE_H3_ID, catalogId: STACK_IMAGE_H3_ID, label: partLabel(STACK_IMAGE_H3_ID), licence: H3_LICENCE, stepsDefault: 6, stepsMax: 6, peak: { gen8: 22 * GB, gen4: 22 * GB, edit: 24 * GB, stream: 2.5 * GB }, loraExtraBytes: 0, edit: true, tiers: ["p16", "p32", "p64", "p128"], warmSeconds: 13, textCapable: true, deadlineMinutes: 2, acceptsLoras: false, rejectsLoraRequests: false, pins: STACK_IMAGE_H3_MODELS, planOrder: null, acceptsInitImage: true, editFamily: null },
  [STACK_IMAGE_KLEIN3_ID]: { id: STACK_IMAGE_KLEIN3_ID, catalogId: STACK_IMAGE_KLEIN3_ID, label: partLabel(STACK_IMAGE_KLEIN3_ID), licence: "FLUX Kommunity License", stepsDefault: 16, stepsMax: 16, peak: { gen8: 33_900_000_000, gen4: 33_900_000_000, edit: 37_400_000_000 }, loraExtraBytes: 0, edit: true, tiers: ["p64", "p128"], warmSeconds: 25, textCapable: true, deadlineMinutes: 8, coldStartMinutes: 6, acceptsLoras: false, rejectsLoraRequests: true, pins: STACK_IMAGE_KLEIN3_MODELS, planOrder: null, acceptsInitImage: false, editFamily: STACK_IMAGE_KLEIN3_ID },
};
export const DEFAULT_FAMILY: ImageFamilyId = "flux2-klein-4b";

/** Hard ceilings in the Stack, not settings. */
export const IMAGE_MIN_SIDE = 256;
export const IMAGE_MAX_SIDE = 2048;
export const IMAGE_SIZE_STEP = 16;
export const IMAGE_DEFAULT_SIZE = "1024x1024";
export const IMAGE_MAX_COUNT = 4;
export const IMAGE_MAX_PROMPT_CHARS = 20_000;
export const IMAGE_MAX_INPUT_BYTES = 40 * 1024 * 1024;
export const IMAGE_MAX_EDIT_MEGAPIXELS = 25;
export const IMAGE_QUEUE_MAX = 4;
export const IMAGE_FEATHER_MAX = 64;
/** IMGEDIT-01: extra pictures an edit may draw on (a person to add, an object to copy) beside the one it changes. */
export const IMAGE_REFERENCES_MAX = 2;
/** H3-IMAGE-STACK-01: MiniMax H3-Image takes up to 16 input pictures in one edit; the picture being changed is the first of them, so 15 more may ride beside it. */
export const H3_MAX_PICTURES = 16;
/** Extra pictures an edit may draw on beside the one it changes, by model. */
export const referencesMaxFor = (family: ImageFamilyId): number => family === STACK_IMAGE_H3_ID ? H3_MAX_PICTURES - 1 : family === STACK_IMAGE_KLEIN3_ID ? 9 : IMAGE_REFERENCES_MAX;
export const IMAGE_FEATHER_DEFAULT = 12;

export const isFamilyId = (value: string): value is ImageFamilyId => (IMAGE_LORA_BASES as readonly string[]).includes(value) || value === STACK_IMAGE_QWEN_ID || value === STACK_IMAGE_H3_ID || value === STACK_IMAGE_KLEIN3_ID;

function recordsOf(family: ImageFamilyId): CatalogModelLike[] {
  const id = IMAGE_FAMILIES[family].catalogId;
  return [...STACK_IMAGE_ENGINE_MODELS, ...STACK_IMAGE_H3_MODELS].filter((pin) => pin.id === id || pin.id.startsWith(`${id}-`));
}

/** The suite says which families are installed without installing 16 GB of weights; null puts the real check back. */
let installedOverride: Set<ImageFamilyId> | null = null;
export function __setInstalledFamiliesForTests(families: ImageFamilyId[] | null): void { installedOverride = families ? new Set(families) : null; }

/** Whether every pinned file of the family is installed and verified. */
export function familyInstalled(family: ImageFamilyId): boolean {
  if (installedOverride) return installedOverride.has(family);
  return recordsOf(family).every((pin) => {
    const record = getModel(pin.id);
    return !!record?.modelPath && !!record.verifiedAt && existsSync(record.modelPath);
  });
}

/** The hub-cache snapshot folder the worker loads from, or null when the family is not fully installed. */
export function familySnapshot(family: ImageFamilyId): string | null {
  if (!familyInstalled(family)) return null;
  if (installedOverride) return `/models/${family}`;
  // MiniMax H3-Image: the runner reads one folder that links the five files of its two repositories (images/h3Layout.ts).
  if (family === STACK_IMAGE_H3_ID) { const primary = recordsOf(family).map((pin) => getModel(pin.id)).find((record) => record?.modelPath); const root = primary?.modelPath ? modelsRootFor(diskIdOfPath(primary.modelPath)) : join(h3GenRoot(), "models"); return buildH3ModelsDir(root, (id) => { const record = getModel(id); return record?.modelPath ?? null; }); }
  const primary = recordsOf(family).find((pin) => pin.id === IMAGE_FAMILIES[family].catalogId)!;
  const record = getModel(primary.id)!;
  const file = primary.download!.hub_file!;
  return record.modelPath!.endsWith(`/${file}`) ? record.modelPath!.slice(0, -(file.length + 1)) : null;
}

export function installedFamilies(): ImageFamilyId[] { return (Object.keys(IMAGE_FAMILIES) as ImageFamilyId[]).filter(familyInstalled); }

export function installPlanFor(family?: ImageFamilyId): CatalogModelLike[] {
  if (family) return recordsOf(family);
  return STACK_IMAGE_ENGINE_MODELS.filter((pin) => recordsOf(DEFAULT_FAMILY).includes(pin));
}

export type Tier = string;
export function runsOnTier(family: ImageFamilyId, tier: string): boolean { return (IMAGE_FAMILIES[family].tiers as string[]).includes(tier); }

/** Bits the weights are quantized to at load; null for bf16. */
export function quantizeFor(family: ImageFamilyId, mode: "generate" | "edit", tier: string): number | null {
  if (mode === "edit" || family === STACK_IMAGE_QWEN_ID || family === STACK_IMAGE_H3_ID || family === STACK_IMAGE_KLEIN3_ID) return null;
  if (family === "flux2-klein-4b" && tier === "p32") return 4;
  return 8;
}

/** `stream` asks for the streaming peak of a family that has one (MiniMax H3-Image); any other family ignores it. */
export function peakBytes(family: ImageFamilyId, mode: "generate" | "edit", quantize: number | null, loras: number, count = 1, stream = false): number {
  const info = IMAGE_FAMILIES[family];
  if (stream && info.peak.stream !== undefined) return info.peak.stream;
  const base = mode === "edit" ? info.peak.edit : quantize === 4 ? info.peak.gen4 : info.peak.gen8;
  // Pixels beyond 1024 x 1024 cost activations; the measured peak is at 1 megapixel.
  void count;
  return base + (loras > 0 ? info.loraExtraBytes : 0);
}

export interface Availability { available: boolean; code: string | null; reason: string | null; tier: string; }
export function imageAvailability(supported: boolean, tier = getGovernorStatus().tier, totalMemoryBytes = getGovernorStatus().totalMemoryBytes): Availability {
  if (!supported) return { available: false, code: "unsupported", reason: `The picture generator is not available on ${process.platform} ${process.arch} yet.`, tier };
  if (!templateBehavior(tier).pictures) return { available: false, code: "not_available_on_this_computer", reason: `Pictures need a computer with 32 GB of memory or more; this one has ${Math.round(totalMemoryBytes / 1_073_741_824)} GB.`, tier };
  return { available: true, code: null, reason: null, tier };
}

export function parseSize(size: string | undefined): { width: number; height: number } | string {
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(size ?? IMAGE_DEFAULT_SIZE);
  if (!match) return `The size must look like ${IMAGE_DEFAULT_SIZE}.`;
  const width = Number(match[1]); const height = Number(match[2]);
  if (width % IMAGE_SIZE_STEP || height % IMAGE_SIZE_STEP) return `Width and height must be multiples of ${IMAGE_SIZE_STEP} (${IMAGE_DEFAULT_SIZE} is the default).`;
  if (width < IMAGE_MIN_SIDE || height < IMAGE_MIN_SIDE || width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE) return `Each side must be between ${IMAGE_MIN_SIDE} and ${IMAGE_MAX_SIDE} pixels.`;
  return { width, height };
}
