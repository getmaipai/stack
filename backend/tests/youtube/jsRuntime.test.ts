import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineDir, ensureEngine, engineToolPath } from "@/lib/engineInstall";
import { NODE_RUNTIME_NAME, NODE_RUNTIME_PINS, nodeRuntimePinFor } from "@/media/pins";
import { defaultToolbox } from "@/media/tools";
import { createYouTubeFallback } from "@/youtube/fallback";

test("Node pins identify the nested archive executable for every supported platform", () => {
  expect(NODE_RUNTIME_PINS).toHaveLength(3);
  for (const pin of NODE_RUNTIME_PINS) {
    expect(pin.name).toBe(NODE_RUNTIME_NAME); expect(pin.tool).toBe("bin/node");
    expect(pin.archive.url).toBe(`https://nodejs.org/dist/v24.24.0/node-v24.24.0-${pin.platform}-${pin.arch}.tar.gz`);
    expect(pin.archive.sha256).toMatch(/^[a-f0-9]{64}$/); expect(pin.archive.approxBytes).toBeGreaterThan(50_000_000);
  }
});

test("yt-dlp fallback ensures pinned Node and passes its absolute executable path", async () => {
  const pin = nodeRuntimePinFor()!; const root = engineDir(pin); const executable = engineToolPath(pin, NODE_RUNTIME_NAME);
  mkdirSync(join(root, "bin"), { recursive: true }); writeFileSync(executable, "fixture node");
  const ensured: string[] = []; const originalPath = defaultToolbox.path;
  (defaultToolbox as any).path = async (tool: string) => { ensured.push(tool); return tool === "node-runtime" ? executable : "/fixture/yt-dlp"; };
  try {
    let argv: string[] = [];
    const fallback = createYouTubeFallback({ route: "direct", exit: "direct", background: false, toolPath: async () => "/fixture/yt-dlp", nodePath: async () => defaultToolbox.path("node-runtime" as any, () => {}), startRelay: async () => ({ port: 1, stop: async () => {} }), issueRelayToken: (() => ({ proxyUrl: "http://127.0.0.1:1", revoke: () => {}, refusal: () => null })) as any, runner: (async (args: string[]) => { argv = args; return { code: 0, stderr: "", aborted: false, stdout: JSON.stringify({ id: "fixture0001", formats: [{ protocol: "https", url: "https://media.invalid/a", filesize: 1, format_id: "137", ext: "mp4", vcodec: "avc1", acodec: "none" }] }) }; }) as any });
    await fallback.streams("fixture0001", { audience: "adult" });
    expect(ensured).toContain(NODE_RUNTIME_NAME);
    expect(argv).toContain("--js-runtimes"); expect(argv).toContain(`node:${executable}`);
  } finally { (defaultToolbox as any).path = originalPath; rmSync(root, { recursive: true, force: true }); }
});
