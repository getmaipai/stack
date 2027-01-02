import { expect, test } from "bun:test";
import { componentDefs, DISK_ROW, unitMeta } from "@/lib/components";
import { buildDiskPlan } from "@/lib/diskPlan";
import { STACK_MODELS } from "@/lib/modelCatalog";
import { plannedPinsFor } from "@/lib/installPlan";
import { PRIVACY_ROWS } from "@/lib/privacy";
import { PROFILE_TIERS } from "@/profiles";
import engineCatalog from "@/rows/engineCatalog.json";
import { partDef } from "@/lib/partDefs";
import { voiceSeparateService } from "@/separate/separate";
import { voiceSeparateCheckpoint, voiceSeparateEnvironmentReady, VOICE_SEPARATE_MODEL_ID } from "@/separate/worker";

const ID = "mossformer2-ss-16k";

test("the weights are one pinned file: exact revision, checksum, size and licence", () => {
  expect(VOICE_SEPARATE_MODEL_ID).toBe(ID);
  const pin = STACK_MODELS.find((candidate) => candidate.id === ID)!;
  expect(pin).toMatchObject({ role: "stt", component: "voice-separate", engine: "voice-separate", license: "Apache-2.0", repo: "alibabasglab/MossFormer2_SS_16K", revision: "407cb030cd66340918ebb6c8cc63b18f8592cdbe" });
  expect(pin.download!.url).toContain("/resolve/407cb030cd66340918ebb6c8cc63b18f8592cdbe/last_best_checkpoint.pt");
  expect(pin.download!.files).toEqual([{ path: "last_best_checkpoint.pt", sha256: "00a3a48bda492db1e829b85dd443f8f43a43039a3e90f1a24962ea9caf14a11a", bytes: 670_353_271 }]);
});

test("one part installs the weights and the environment, through the normal install path", () => {
  const unit = componentDefs().find((candidate) => candidate.id === ID)!;
  expect(unit.pins.map((pin) => pin.id)).toEqual([ID]);
  expect(unit.envs.map((env) => env.name)).toEqual(["voice-separate"]);
  expect(unit.envs[0]!.approxBytes).toBeGreaterThan(0);
  expect(typeof unit.envs[0]!.stop).toBe("function");
  expect(unitMeta(ID)).toMatchObject({ group: "voice", role: "media" });
  expect(partDef(ID)?.kind).toBe("model");
  expect(partDef("voice-separate")?.kind).toBe("engine");
  expect(DISK_ROW[ID]).toBe("voice-separate");
  expect(engineCatalog.managedRuntimes.map((row) => row.name)).toContain("voice-separate");
});

test("it is optional everywhere: no computer installs it on its own", () => {
  for (const tier of PROFILE_TIERS) {
    expect(plannedPinsFor(tier).map((entry) => entry.pin.id)).not.toContain(ID);
    const plan = buildDiskPlan(tier);
    const row = plan.rows.find((candidate) => candidate.id === "voice-separate")!;
    expect(row).toMatchObject({ need: "optional", model_ids: [ID], download_bytes: 670_353_271, feature: "stt" });
    expect(plan.rows.find((candidate) => candidate.id === "engine:voice-separate")).toMatchObject({ kind: "engine", basis: "estimate" });
  }
});

test("until it is installed, nothing reports it ready", () => {
  expect(voiceSeparateCheckpoint()).toBeNull();
  expect(voiceSeparateEnvironmentReady()).toBe(false);
  expect(voiceSeparateService.stopIfIdle()).toBe(false);
});

test("the privacy page names the download", () => {
  expect(PRIVACY_ROWS.find((row) => row.id === "downloads")!.carries).toContain("MossFormer2 speech separation");
});
