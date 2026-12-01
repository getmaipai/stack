// BROWSER-25: a compiled Stack binary runs on a machine where the build folder is gone. playwright-core reads its own package.json at load time
// from a path baked in at build time; the repo patches those reads (patches/playwright-core@1.65.1.patch). This builds a tiny binary that loads the
// library from a scratch copy, deletes the copy, and runs the binary: it must load and attach to nothing without throwing.
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a compiled binary loads playwright-core after its build folder is deleted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pw-compiled-"));
  try {
    cpSync(join(import.meta.dir, "..", "node_modules", "playwright-core"), join(dir, "node_modules", "playwright-core"), { recursive: true, dereference: true });
    writeFileSync(join(dir, "entry.ts"), `import { chromium } from "playwright-core"; console.log(typeof chromium.connectOverCDP);\n`);
    const built = Bun.spawnSync([process.execPath, "build", "entry.ts", "--compile", "--outfile", join(dir, "out", "entry-bin")], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    expect(built.exitCode).toBe(0);
    rmSync(join(dir, "node_modules"), { recursive: true, force: true });
    rmSync(join(dir, "entry.ts"));
    const ran = Bun.spawnSync([join(dir, "out", "entry-bin")], { cwd: tmpdir(), stdout: "pipe", stderr: "pipe" });
    expect(ran.stderr.toString()).not.toContain("Cannot find module");
    expect(ran.stdout.toString().trim()).toBe("function");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 120_000);
