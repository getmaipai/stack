// The real CareEnv, and the swap tests use. The root helper is `sudo -n /usr/local/sbin/maipai-hwctl <verb> <args...>`.
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "@/lib/fs";
import { join } from "node:path";
import type { CareEnv } from "./types";

export const HELPER_PATH = "/usr/local/sbin/maipai-hwctl";

function run(cmd: string, args: string[], timeoutMs = 4000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? (error as unknown as { code: number }).code : 1) : 0;
        resolve({ code, out: String(stdout) + (code ? String(stderr) : "") });
      });
    } catch { resolve({ code: 127, out: "" }); }
  });
}

export function realEnv(root = "/"): CareEnv {
  const p = (path: string) => join(root, path);
  return {
    root, platform: process.platform, run,
    helper: (verb, args) => (process.platform === "linux" ? run("sudo", ["-n", HELPER_PATH, verb, ...args], 15_000) : Promise.resolve({ code: 127, out: "no helper on this system" })),
    helperInstalled: () => process.platform === "linux" && existsSync(HELPER_PATH),
    readText: (path) => { try { return readFileSync(p(path), "utf8"); } catch { return null; } },
    list: (path) => { try { return readdirSync(p(path)).sort(); } catch { return []; } },
    exists: (path) => existsSync(p(path)),
    mtime: (path) => { try { return statSync(p(path)).mtimeMs; } catch { return null; } },
    realpath: (path) => { try { return realpathSync(p(path)); } catch { return null; } },
  };
}

let current: CareEnv = realEnv();
export const careEnv = (): CareEnv => current;
export function __setCareEnvForTests(env: CareEnv | null): void { current = env ?? realEnv(); }
