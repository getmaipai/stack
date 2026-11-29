// The small engine behind the SponsorSieve part: onnxruntime-web (WASM, the same loader the end-of-turn model uses, because the
// native addon segfaults under Bun) over the installed int8 file, plus the tokenizer beside it. Nothing here is bundled: the part
// is downloaded and checksummed through the normal install flow, and a missing part means `sponsorSieveFor()` returns null.
// @ts-ignore - no resolvable .d.ts for the ort-web ESM bundle under Bun
import * as ort from "onnxruntime-web";
import type { InferenceSession } from "onnxruntime-web";
import { dirname, join } from "node:path";
import { existsSync, readFileSync } from "@/lib/fs";
import { isCompiledBinary } from "@/lib/paths";
import { BpeTokenizer } from "./bpeTokenizer";
import { findSieveSpans, type SieveInfer, type SieveSpan } from "./sponsorSieve";
import type { TranscriptSegment } from "./transcript";

export const SPONSORSIEVE_COMPONENT = "ad-detection";
export const SPONSORSIEVE_FILES = { model: "model_int8.onnx", tokenizer: "tokenizer.json" } as const;

export interface SponsorSieve { spans(segments: readonly TranscriptSegment[]): Promise<SieveSpan[]> }

/** The two installed files, or null when the part is not installed (or half installed). */
export function sponsorSieveFilesIn(dir: string | null | undefined): { model: string; tokenizer: string } | null {
  if (!dir) return null;
  const files = { model: join(dir, SPONSORSIEVE_FILES.model), tokenizer: join(dir, SPONSORSIEVE_FILES.tokenizer) };
  return existsSync(files.model) && existsSync(files.tokenizer) ? files : null;
}

let sessionKey = "";
let sessionPromise: Promise<InferenceSession> | null = null;

function loadSession(modelPath: string): Promise<InferenceSession> {
  if (!sessionPromise || sessionKey !== modelPath) {
    if (isCompiledBinary) ort.env.wasm.wasmPaths = join(dirname(process.execPath), "ort-wasm") + "/";
    ort.env.wasm.numThreads = 4;
    ort.env.logLevel = "fatal";
    sessionKey = modelPath;
    sessionPromise = ort.InferenceSession.create(new Uint8Array(readFileSync(modelPath)), { executionProviders: ["wasm"] }).catch((err: unknown) => { sessionPromise = null; throw err; });
  }
  return sessionPromise;
}

export function createSponsorSieve(files: { model: string; tokenizer: string }): SponsorSieve {
  const tokenizer = BpeTokenizer.fromText(readFileSync(files.tokenizer, "utf8"));
  const infer: SieveInfer = async (ids) => {
    const session = await loadSession(files.model);
    const input = new ort.Tensor("int64", BigInt64Array.from(ids, (id) => BigInt(id)), [1, ids.length]);
    const mask = new ort.Tensor("int64", BigInt64Array.from(ids, () => 1n), [1, ids.length]);
    const result = await session.run({ input_ids: input, attention_mask: mask });
    const out = Object.values(result)[0] as unknown as { data: Float32Array; dims: number[] };
    const classes = out.dims[out.dims.length - 1]!;
    return ids.map((_, t) => Float64Array.from(out.data.subarray(t * classes, (t + 1) * classes)));
  };
  return { spans: (segments) => findSieveSpans(segments, tokenizer, infer) };
}

export function __resetSponsorSieveForTests(): void { sessionPromise = null; sessionKey = ""; }
