import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ENV_READY_MARKER, ensureUvEnvironment, uvEnvironmentStale } from "@/lib/uvEnvironment";

function built(installed: string, wanted: string) {
  const root = mkdtempSync(join(tmpdir(), "uvstale-"));
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "requirements.txt"), installed);
  writeFileSync(join(root, "wanted.txt"), wanted);
  writeFileSync(join(root, "proof"), "");
  writeFileSync(join(root, ENV_READY_MARKER), "");
  return { name: "t", version: "1", root, requirements: join(root, "wanted.txt"), proof: join(root, "proof") };
}
const pin = (version: string) => `pillow==${version} \\\n    --hash=sha256:aa\n`;

test("an environment built from an older package list is stale", () => {
  expect(uvEnvironmentStale(built(pin("12.1.0"), pin("13.0.0")))).toBe(true);
});

test("a comment or hash-only difference rebuilds nothing", async () => {
  const spec = built(pin("13.0.0"), `# a note\n${pin("13.0.0")}    --hash=sha256:bb\n`);
  expect(uvEnvironmentStale(spec)).toBe(false);
  await ensureUvEnvironment(spec);
  expect(existsSync(join(spec.root, ENV_READY_MARKER))).toBe(true);
});

test("an environment with no recorded list is left alone", () => {
  const spec = built(pin("1"), pin("2"));
  expect(uvEnvironmentStale({ ...spec, root: join(spec.root, "missing") })).toBe(false);
});
