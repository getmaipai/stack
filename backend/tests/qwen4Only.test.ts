// Owner decision 2026-12-08: Qwen4 35B-A3B Heretic v2 is the one chat and coding model. The older chat and coding models are retired,
// nothing in the catalog, the part rows or the roles names them, and there is no coding mode or Max chat swap to load them.
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STACK_MODELS, SPLASH_LOCAL_CHAT_MODELS } from "@/lib/modelCatalog";
import { RETIRED_MODELS, isRetiredModelId } from "@/lib/retiredModels";

const OLD = ["qwen3-8-flash-next-177b-huihui-abliterated-iq4-xs", "qwen3-8-flash-next-177b-dflash2-draft", "qwen3-6-35b-a3b-huihui-abliterated-q4-k-m", "qwen3-6-35b-a3b-huihui-abliterated-dflash2-draft", "qwen3-6-35b-a3b-ud-q4-k-xl", "qwen3-6-35b-a3b-mmproj-f16", "qwen3-8-27b-huihui-abliterated-iq4-xs", "qwen3-8-27b-huihui-abliterated-mmproj-bf16", "qwen3.8-27b-ud-q4-k-m", "qwen3.8-27b-dflash2-draft"];
const src = (path: string) => join(import.meta.dir, "..", path);

test("every old chat and coding model is retired and none is in the catalog", () => {
  for (const id of OLD) { expect(isRetiredModelId(id)).toBe(true); expect(STACK_MODELS.some((pin) => pin.id === id)).toBe(false); }
  expect(RETIRED_MODELS.length).toBeGreaterThanOrEqual(OLD.length);
});

test("the only Splash chat model is Qwen4 Heretic v2, and it serves coding lanes", () => {
  expect(SPLASH_LOCAL_CHAT_MODELS.map((entry) => entry.pin.id)).toEqual(["qwen4-35b-a3b-heretic-v2-ud-q4-k-xl"]);
  expect((SPLASH_LOCAL_CHAT_MODELS[0]!.pin.launch as { servesCoding?: boolean }).servesCoding).toBe(true);
  expect(STACK_MODELS.filter((pin) => pin.role === "coding")).toEqual([]);
});

test("no coding mode: the swap transaction, its route and its setting are gone", () => {
  for (const file of ["src/lib/homeMode.ts", "src/lib/homeModeRuntime.ts", "src/routes/homeMode.ts"]) expect(existsSync(src(file))).toBe(false);
  expect(readFileSync(src("src/settings.ts"), "utf8")).not.toContain("stack.engines.coding.home_mode");
  expect(readFileSync(src("src/lib/splashStore.ts"), "utf8")).not.toContain("codingModeHeavy");
});
