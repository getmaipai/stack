// PREP-37: the coding component Home's installer asks the Stack to put on a hub. The two downloads are stubbed by programs on PATH.
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const COMPONENT = join(import.meta.dir, "..", "..", "scripts", "coding-component");

/** A scratch hub with a stub Bun (makes what a frozen install would), curl, tar, and a shasum that answers `digest` for the archive. */
function hub(digest: "right" | "wrong" = "right") {
  const root = mkdtempSync(join(tmpdir(), "stack-coding-"));
  const stubs = join(root, "stubs");
  mkdirSync(stubs);
  cpSync(COMPONENT, join(root, "component"), { recursive: true });
  const script = readFileSync(join(COMPONENT, "install.sh"), "utf8");
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const good = script.match(new RegExp(`echo "${process.platform}_${arch} ([0-9a-f]{64})"`))![1]!;
  const stub = (name: string, body: string) => writeFileSync(join(stubs, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub("bun", `[ "$1 $2 $3" = "install --frozen-lockfile --production" ] || exit 9
mkdir -p node_modules/.bin && for p in codex codex-acp claude-agent-acp srt; do printf '#!/usr/bin/env node\\n' > node_modules/.bin/$p; chmod 755 node_modules/.bin/$p; done`);
  stub("curl", `while [ $# -gt 0 ]; do [ "$1" = -o ] && echo archive > "$2"; shift; done`);
  stub("tar", `echo '#!/bin/bash' > "$4/gitleaks"`);
  stub("shasum", `case "$3" in *gitleaks*) echo "${digest === "right" ? good : "0"}  $3" ;; *) echo "lockdigest  $3" ;; esac`);
  const dest = join(root, ".coding");
  const install = () => {
    const result = Bun.spawnSync(["bash", join(root, "component", "install.sh"), dest, join(stubs, "bun")], { env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: join(root, "home") } });
    return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() };
  };
  return { root, dest, stubs, install };
}

describe("the coding component (PREP-37)", () => {
  test("every direct package is pinned to one version and locked with an integrity hash", () => {
    const pkg = JSON.parse(readFileSync(join(COMPONENT, "package.json"), "utf8")).dependencies as Record<string, string>;
    const lock = readFileSync(join(COMPONENT, "bun.lock"), "utf8");
    expect(Object.keys(pkg).sort()).toEqual(["@agentclientprotocol/claude-agent-acp", "@agentclientprotocol/codex-acp", "@anthropic-ai/sandbox-runtime"]);
    for (const [name, version] of Object.entries(pkg)) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(lock.split("\n").find((line) => line.includes(`["${name}@${version}"`))).toContain("sha512-");
    }
  });

  test("installs every program where Home looks, with node as the given Bun", () => {
    const { root, dest, stubs, install } = hub();
    try {
      expect(install().code).toBe(0);
      for (const name of ["codex", "codex-acp", "claude-agent-acp", "srt"]) expect(existsSync(join(dest, "node_modules", ".bin", name))).toBe(true);
      expect(existsSync(join(dest, "bin", "gitleaks"))).toBe(true);
      expect(lstatSync(join(dest, "bin", "node")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(dest, "bin", "node"))).toBe(join(stubs, "bun"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("a download that does not match its checksum installs nothing and says what to do", () => {
    const { root, dest, install } = hub("wrong");
    try {
      const result = install();
      expect(result.code).toBe(1);
      expect(result.out).toContain("run the installer again");
      expect(existsSync(dest)).toBe(false);
      expect(existsSync(`${dest}.new`)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("the pinned one already there is left alone", () => {
    const { root, dest, stubs, install } = hub();
    try {
      expect(install().code).toBe(0);
      writeFileSync(join(stubs, "bun"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
      const again = install();
      expect(again.code).toBe(0);
      expect(again.out).toBe("");
      expect(existsSync(join(dest, "node_modules", ".bin", "codex"))).toBe(true);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
