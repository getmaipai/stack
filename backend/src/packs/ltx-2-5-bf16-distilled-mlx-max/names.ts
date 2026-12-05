import { packFor } from "@/packs/loader";

const MAX = "ltx25max" as const;
const MODEL_TOKEN = "ltx-2" as const;

/** Model-specific identifiers and optional source metadata owned by the Max pack. */
export const LTX25_MAX_NAMES = {
  quality: MAX,
  modelId: "ltx-2-5-bf16-distilled-mlx-max",
  modelLabel: "LTX-2.5 Max",
  issueLabel: "LTX-2.5",
  devIssueName: "LTX-2.5 Max audio-driven",
  promptError: "An LTX-2.5 clip can use at most 2 styles. Leave one out.",
  wrongLora: "Pick a LoRA made for LTX-2.5.",
  base23Id: "ltx-2.3",
  base25Id: "ltx-2.5",
  retiredModelId: "ltx-2-3-distilled-mlx",
  hyphenModel: "ltx-2-3-distilled-mlx",
  oldQualityName: "ltx25-max",
  devTransformer: {
    id: "ltx-2-5-22b-dev-transformer-bf16",
    file: "diffusion_models/ltx-2.5-22b-dev-transformer-bf16.safetensors",
    sourceFile: "ltx-2.5-22b-dev-transformer-bf16.safetensors",
    url: "https://huggingface.co/Lightricks/LTX-2.5/resolve/dd53cc2cd45bbeaa3563dfb575cba3f49cf44761/diffusion_models/ltx-2.5-22b-dev-transformer-bf16.safetensors",
    sha256: "0".repeat(64),
    approxBytes: 42_018_190_584,
    licence: "ltx-2.x-community-2026-08-11",
    revision: "dd53cc2cd45bbeaa3563dfb575cba3f49cf44761",
    engine: "ltx25-max-gen",
  },
  hdLandscape: "1920x1088",
  hdPortrait: "1088x1920",
  hdWidth: 1920,
  hdHeight: 1088,
  profile: "quality",
} as const;

export function ltx25MaxPackNames() {
  const pack = packFor(LTX25_MAX_NAMES.modelId)?.pack;
  if (!pack) throw new Error(`Required model pack "${LTX25_MAX_NAMES.modelId}" is not loaded.`);
  return LTX25_MAX_NAMES;
}
