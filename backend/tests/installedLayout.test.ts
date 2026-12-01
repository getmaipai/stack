// BROWSER-25: the Stack as Home's installer places it. scripts/build-binary.sh builds the folder (binary, migrations, backend-src, ...); the test copies it
// to a fresh folder and runs the binary's own `check-browser-engine` from there, with the working folder elsewhere: playwright-core must load, at its pin and licence.
import { expect, test } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the installed binary loads playwright-core at its pin and licence", () => {
  const root = mkdtempSync(join(tmpdir(), "stack-installed-"));
  try {
    const built = join(root, "built");
    const repo = join(import.meta.dir, "..", "..");
    const build = Bun.spawnSync(["bash", "scripts/build-binary.sh"], { cwd: repo, env: { ...process.env, OUT_DIR: built, SKIP_VERIFY: "1" }, stdout: "pipe", stderr: "pipe" });
    expect(build.exitCode, build.stderr.toString() + build.stdout.toString().slice(-600)).toBe(0);
    const installed = join(root, "installed");
    cpSync(built, installed, { recursive: true });
    const binary = readdirSync(installed).find((name) => name.startsWith("maipai-stack-"))!;
    const ran = Bun.spawnSync([join(installed, binary), "check-browser-engine"], { cwd: tmpdir(), env: { PATH: process.env.PATH ?? "", HOME: root }, stdout: "pipe", stderr: "pipe" });
    expect(ran.exitCode, ran.stderr.toString()).toBe(0);
    const report = JSON.parse(ran.stdout.toString()) as { ok: boolean; version: string; licence: string; problems: string[] };
    expect(report).toMatchObject({ ok: true, version: "1.65.1", licence: "Apache-2.0", problems: [] });
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 300_000);
