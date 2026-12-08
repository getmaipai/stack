// Models the Stack no longer carries (owner decision, 2026-11-21: the Ornith 1.5 122B coding
// model is gone; Flash Next is the Max coding and Max chat model, Qwen3.8 27B the everyday
// coding model). This file is the one list of them. It is cleanup data, not a catalog: nothing
// here is pinned, selectable, installed or recommended, and no code path may download one.
//
// What an upgrade does with a leftover copy, in order:
//   1. `retireModels()` runs once at start: it drops the retired records and manifests, clears a
//      saved choice (the chat model setting) that names one with a plain notice, and removes
//      Splash's hardlinked layout of it (the hardlinks would otherwise keep the disk full).
//   2. Tidy (`GET/POST /stack/v1/components/tidy`, and the start-up storage sweep) then lists the
//      model's own folder and its draft's folder as orphan folders and removes them. A retired
//      folder is recognised by name, so the three-folder and 25 GB safety limit for unknown
//      folders does not apply to it.
export interface RetiredModel { id: string; /** The repository Splash's layout used, so its hub folder can be removed; null when none. */ repo: string | null; retiredOn: string; why: string; }

export const RETIRED_MODELS: readonly RetiredModel[] = [
  { id: "ornith-1-5-122b-mlx-4bit", repo: "ezoushen/ornith-1.5-122b-mlx-4bit", retiredOn: "2026-11-21", why: "Replaced by Flash Next (Max coding and Max chat) and Qwen3.8 27B (everyday coding)." },
  { id: "ornith-1-5-122b-dflash2-draft", repo: "incoai/Ornith-1.5-122B-DFlash2", retiredOn: "2026-11-21", why: "The draft of the retired Ornith 1.5 122B model." },
  // Owner decision 2026-12-08: Qwen4 35B-A3B Heretic v2 is the one chat and coding model. Re-download ids are the repositories below (revisions: git history of modelCatalog.ts).
  { id: "qwen3-8-flash-next-177b-huihui-abliterated-iq4-xs", repo: "huihui-ai/Huihui-Qwen3.8-Flash-Next-abliterated-v2-GGUF", retiredOn: "2026-12-08", why: "Qwen4 Heretic v2 is the only chat and coding model; the Max chat swap is gone." },
  { id: "qwen3-8-flash-next-177b-dflash2-draft", repo: "incoai/Qwen3.8-Flash-Next-DFlash2", retiredOn: "2026-12-08", why: "The draft of the retired Flash Next 177B model." },
  { id: "qwen3-6-35b-a3b-huihui-abliterated-q4-k-m", repo: "mradermacher/Huihui-Qwen3.6-35B-A3B-abliterated-GGUF", retiredOn: "2026-12-08", why: "Replaced by Qwen4 Heretic v2." },
  { id: "qwen3-6-35b-a3b-huihui-abliterated-dflash2-draft", repo: "incoai/Qwen3.6-35B-A3B-DFlash2", retiredOn: "2026-12-08", why: "The draft of the retired Huihui Qwen3.6 35B model." },
  { id: "qwen3-6-35b-a3b-ud-q4-k-xl", repo: "unsloth/Qwen3.6-35B-A3B-GGUF", retiredOn: "2026-12-08", why: "Replaced by Qwen4 Heretic v2." },
  { id: "qwen3-6-35b-a3b-mmproj-f16", repo: "unsloth/Qwen3.6-35B-A3B-GGUF", retiredOn: "2026-12-08", why: "The picture projector of the retired Qwen3.6 35B model." },
  { id: "qwen3-8-27b-huihui-abliterated-iq4-xs", repo: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", retiredOn: "2026-12-08", why: "Replaced by Qwen4 Heretic v2." },
  { id: "qwen3-8-27b-huihui-abliterated-mmproj-bf16", repo: "huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF", retiredOn: "2026-12-08", why: "The picture projector of the retired Huihui Qwen3.8 27B model." },
  { id: "qwen3.8-27b-ud-q4-k-m", repo: "unsloth/Qwen3.8-27B-GGUF", retiredOn: "2026-12-08", why: "Coding now rides Qwen4 Heretic v2's chat lanes; there is no separate coding model." },
  { id: "qwen3.8-27b-dflash2-draft", repo: "incoai/Qwen3.8-27B-DFlash2", retiredOn: "2026-12-08", why: "The draft of the retired coding model." },
];

const retiredIds = new Set(RETIRED_MODELS.map((model) => model.id));
export const isRetiredModelId = (id: string): boolean => retiredIds.has(id);
export const retiredModelIds = (): string[] => RETIRED_MODELS.map((model) => model.id);
