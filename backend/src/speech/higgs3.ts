// The Higgs Audio v3 voice engine's runtime: its own Python environment (torch on the Apple GPU, transformers 5.x, torchcodec), assembled
// from the pinned uv and a hashed requirements file by the same builder as the other voice engines, and launched with the same server
// script, `mlx_tts_server.py --engine higgs-v3`, which speaks the Chatterbox wire (same form, chunked 24 kHz WAV). The supervisor launches
// it only when the setting `stack.voice.engine` names `higgs-v3`; never by default.
import { chmodSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { MANAGED_RUNTIMES } from "@/lib/engineCatalog";
import { engineTagRoot } from "@/lib/store/layout";
import { ensureUvEnvironment, uvEnvironmentReady, uvVenvPath, type UvEnvironmentSpec } from "@/lib/uvEnvironment";
import darwinArm64Requirements from "./higgs3.darwin-arm64.requirements.txt" with { type: "file" };
import serverScript from "./mlx_tts_server.py" with { type: "file" };
import engineGuardScript from "./engine_guard.py" with { type: "file" };

export const HIGGS3_RUNTIME_NAME = "higgs3";
export const HIGGS3_RUNTIME_VERSION = MANAGED_RUNTIMES.find((runtime) => runtime.name === HIGGS3_RUNTIME_NAME)?.version ?? "1.0.0";
export const HIGGS3_ENGINE_ID = "higgs-v3";

/** The hashed requirements file for this platform; MLX is Apple silicon only, so any other platform has none. */
export function higgs3RequirementsFileFor(platform = process.platform, arch = process.arch): string | null {
  if (platform === "darwin" && arch === "arm64") return darwinArm64Requirements;
  return null;
}

export function higgs3Root(): string { return engineTagRoot(HIGGS3_RUNTIME_NAME, HIGGS3_RUNTIME_VERSION); }
export function higgs3Venv(): string { return uvVenvPath(higgs3Root()); }
export function higgs3Python(): string { return join(higgs3Venv(), "bin", "python"); }
/** The transformers package's own model loader: proof the sync finished with a version that has it. */
export function higgs3Proof(): string { return join(higgs3Venv(), "lib", "python3.12", "site-packages", "transformers", "models", "auto", "modeling_auto.py"); }

function spec(): UvEnvironmentSpec {
  return { name: HIGGS3_RUNTIME_NAME, version: HIGGS3_RUNTIME_VERSION, root: higgs3Root(), requirements: higgs3RequirementsFileFor(), proof: higgs3Proof() };
}
export function higgs3Installed(): boolean { return uvEnvironmentReady(spec()); }
export function ensureHiggs3Environment(onProgress: (label: string) => void = () => {}, options: { signal?: AbortSignal } = {}): Promise<void> {
  return ensureUvEnvironment(spec(), onProgress, options);
}

/** The server script, its launch-key guard and the streaming wrapper on the real disk (Python cannot open Bun's embedded copies),
 * rewritten at every launch so they always match the Stack. Returns the server script's path. */
export async function materializeHiggs3Server(root = higgs3Root()): Promise<string> {
  const files: Array<[string, string]> = [["mlx_tts_server.py", serverScript], ["engine_guard.py", engineGuardScript]];
  for (const [name, source] of files) {
    const target = join(root, name);
    writeFileSync(target, await Bun.file(source).text());
    chmodSync(target, 0o644);
  }
  return join(root, "mlx_tts_server.py");
}

/** The command that starts the engine: the Higgs3 environment's Python, the shared server script, the hub-cache repo (4-bit or bf16). */
export function higgs3Command(script: string, port: number, repo: string): string[] {
  return [higgs3Python(), script, "--host", "127.0.0.1", "--port", String(port), "--engine", HIGGS3_ENGINE_ID, "--repo", repo];
}
