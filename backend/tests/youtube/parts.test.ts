// YT-PARTS-01: the two YouTube helpers are Stack parts like ffmpeg: pinned,
// listed, in the fresh-install plan, and removed cleanly. No downloads.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { componentDefs, DISK_ROW, listComponents, uninstallComponent } from "@/lib/components";
import { diskPlanForTier } from "@/lib/diskPlan";
import { ENGINE_READY_MARKER } from "@/lib/engineCatalog";
import type { HardwareInfo } from "@/lib/hardware";
import { ytDlpPath } from "@/media/tools";
import { ENV_READY_MARKER } from "@/lib/uvEnvironment";
import { engineCurrentPath, engineTagRoot } from "@/lib/store/layout";
import { readEngineManifest, writeEngineManifest } from "@/lib/store/manifests";
import { BGUTIL_POT_NAME, BGUTIL_POT_PINS, BGUTIL_POT_TAG, bgutilPotPinFor, NODE_RUNTIME_NAME, NODE_RUNTIME_PINS, NODE_RUNTIME_VERSION, nodeRuntimePinFor, YT_DLP_NAME, YT_DLP_VERSION, ytDlpRequirementsFileFor } from "@/media/pins";

const hw: HardwareInfo = { platform: "darwin", arch: "arm64", totalRamGb: 128, cpuCount: 16, isAppleSilicon: true, unifiedMemoryGb: 128, cudaDevices: [], freeDiskBytes: 1_500_000_000_000, osVersion: "test" };
const roots = [YT_DLP_NAME, BGUTIL_POT_NAME, NODE_RUNTIME_NAME].map((name) => dirname(engineTagRoot(name, "x")));
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

test("every supported platform has a pinned, checksummed helper", () => {
  for (const [platform, arch] of [["darwin", "arm64"], ["linux", "arm64"], ["linux", "x64"]] as const) {
    const lines = readFileSync(ytDlpRequirementsFileFor(platform, arch)!, "utf8");
    expect(lines).toContain(`yt-dlp==${YT_DLP_VERSION.replace(/\.0/g, ".")}`);
    expect(lines).toMatch(/--hash=sha256:[a-f0-9]{64}/);
    expect(bgutilPotPinFor(platform, arch)!.archive.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(nodeRuntimePinFor(platform, arch)!.archive.sha256).toMatch(/^[a-f0-9]{64}$/);
  }
  expect(BGUTIL_POT_PINS.every((pin) => pin.archive.url.includes(`/${BGUTIL_POT_TAG}/`))).toBe(true);
  expect(NODE_RUNTIME_PINS.every((pin) => pin.archive.url.includes(`/${NODE_RUNTIME_VERSION}/`) && pin.tool === "bin/node")).toBe(true);
});

test("both helpers are listed parts in the fresh-install plan", async () => {
  const view = (await listComponents(hw)).components;
  for (const id of [YT_DLP_NAME, BGUTIL_POT_NAME, NODE_RUNTIME_NAME]) {
    expect(componentDefs().some((unit) => unit.id === id)).toBe(true);
    expect(view.find((entry) => entry.id === id)).toMatchObject({ group: "tools", state: "notInstalled", plan_need: "recommended" });
    expect(view.find((entry) => entry.id === id)!.licence_name).toBeTruthy();
    expect(DISK_ROW[id]).toBe(id);
    for (const tier of ["p16", "p32", "p64", "p128"] as const) expect(diskPlanForTier(tier)!.default_selected).toContain(id);
  }
});

test("removing a helper takes every version, its link and its record", async () => {
  const pin = bgutilPotPinFor()!;
  for (const [name, tag] of [[YT_DLP_NAME, YT_DLP_VERSION], [BGUTIL_POT_NAME, pin.tag], [NODE_RUNTIME_NAME, NODE_RUNTIME_VERSION]] as const) {
    for (const version of [tag, "older"]) mkdirSync(engineTagRoot(name, version), { recursive: true });
    const proof = name === YT_DLP_NAME ? ytDlpPath() : name === NODE_RUNTIME_NAME ? join(engineTagRoot(name, tag), "bin", "node") : join(engineTagRoot(name, tag), name);
    mkdirSync(dirname(proof), { recursive: true });
    writeFileSync(proof, "fixture");
    writeFileSync(join(engineTagRoot(name, tag), name === YT_DLP_NAME ? ENV_READY_MARKER : ENGINE_READY_MARKER), "now");
    writeEngineManifest({ kind: "engine", name, tag, assetUrl: "fixture", sizeBytes: 1, githubDigest: "", sha256: "", extractedAt: "now", blobs: [] });
  }
  for (const name of [BGUTIL_POT_NAME, NODE_RUNTIME_NAME]) { mkdirSync(dirname(engineCurrentPath(name)), { recursive: true }); symlinkSync(name === BGUTIL_POT_NAME ? pin.tag : NODE_RUNTIME_VERSION, engineCurrentPath(name)); }
  for (const [name, tag] of [[YT_DLP_NAME, YT_DLP_VERSION], [BGUTIL_POT_NAME, pin.tag], [NODE_RUNTIME_NAME, NODE_RUNTIME_VERSION]] as const) {
    expect((await uninstallComponent(name, hw)).removed).toBe(true);
    expect(existsSync(dirname(engineTagRoot(name, "x")))).toBe(false);
    expect(readEngineManifest(name, tag)).toBeNull();
  }
});
