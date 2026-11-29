import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { brokenEnvironments, pointsAtMissingManagedPython } from "@/lib/managedPython";

const root = join(dataDir, "engines");
const good = join(root, "zz-py-good", "1.0.0");
const bad = join(root, "zz-py-bad", "1.0.0");
afterAll(() => { rmSync(join(root, "zz-py-good"), { recursive: true, force: true }); rmSync(join(root, "zz-py-bad"), { recursive: true, force: true }); });

test("a venv whose Python link is dead is found; a working one is not", () => {
  mkdirSync(join(good, "venv", "bin"), { recursive: true });
  mkdirSync(join(bad, "venv", "bin"), { recursive: true });
  writeFileSync(join(good, "real-python"), "");
  symlinkSync(join(good, "real-python"), join(good, "venv", "bin", "python"));
  symlinkSync(join(root, "uv", "python", "cpython-3.12-macos-aarch64-none", "bin", "python3.12"), join(bad, "venv", "bin", "python"));
  const broken = brokenEnvironments();
  expect(broken).toContain(bad);
  expect(broken).not.toContain(good);
  expect(pointsAtMissingManagedPython(join(bad, "venv", "bin", "python"))).toBe(true);
  expect(pointsAtMissingManagedPython(join(good, "venv", "bin", "python"))).toBe(false);
  expect(pointsAtMissingManagedPython("/nonexistent/python")).toBe(false);
});
