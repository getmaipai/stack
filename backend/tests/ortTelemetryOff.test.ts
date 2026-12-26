// onnxruntime's Python wheel sends telemetry to Microsoft unless ORT_DISABLE_TELEMETRY=1 is in the
// environment before the import (measured 2026-12-26 on 1.31.0: 5,108 bytes out, none with it).
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { managedEnv, NO_ORT_TELEMETRY } from "@/lib/uvEnvironment";

const src = join(import.meta.dir, "..", "src");
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
});

test("every managed Python environment switches onnxruntime telemetry off, and a caller cannot switch it back on", () => {
  expect(NO_ORT_TELEMETRY).toEqual({ ORT_DISABLE_TELEMETRY: "1" });
  expect(managedEnv().ORT_DISABLE_TELEMETRY).toBe("1");
  expect(managedEnv({ ORT_DISABLE_TELEMETRY: "0" }).ORT_DISABLE_TELEMETRY).toBe("1");
});

test("no file starts a Python worker with an environment that skips the switch", () => {
  const startsPython = /Bun\.spawn\(\[[^\]]*(uvVenvPython|bin\/python|_PYTHON)/;
  const bare = files(src).filter((path) => {
    const text = readFileSync(path, "utf8");
    return startsPython.test(text) && !text.includes("managedEnv(") && !text.includes("NO_ORT_TELEMETRY");
  }).map((path) => path.slice(src.length + 1));
  expect(bare).toEqual([]);
});
