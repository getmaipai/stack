import { expect, test } from "bun:test";
import { deviceBudget, planFit, solve, type SolverCandidate, type SolverDevice, type SolverRole } from "@/lib/fitSolver";

const GIB = 1_073_741_824;
const g = (n: number): number => Math.round(n * GIB);
const model = (id: string, gbNeed: number, quality: number, weightsGb?: number): SolverCandidate => ({ id, label: id, needBytes: g(gbNeed), quality, weightsBytes: weightsGb === undefined ? undefined : g(weightsGb) });

const laptop: SolverDevice = { id: "gpu0", name: "Laptop GPU", kind: "internal", usableBytes: deviceBudget(g(8), g(0.5)), bandwidthBytesPerSec: g(400) };
const ram: SolverDevice = { id: "cpu", name: "System memory", kind: "cpu", usableBytes: g(20), bandwidthBytesPerSec: g(40) };
const egpu = (id: string, totalGb: number): SolverDevice => ({ id, name: `External GPU ${id}`, kind: "external", usableBytes: deviceBudget(g(totalGb), 0), bandwidthBytesPerSec: g(400) });

const chat: SolverRole = { role: "chat", critical: true, priority: 10, residency: "resident", speedFloorTps: 10, candidates: [model("chat-s", 3.4, 1, 2.5), model("chat-m", 6, 2, 4.7), model("chat-l", 17.5, 3, 16)] };
const speech = (role: "stt" | "tts" | "embed"): SolverRole => ({ role, critical: true, priority: 5, residency: "resident", cpuAllowed: true, prefersCpu: true, candidates: [model(`${role}-s`, 0.3, 1), model(`${role}-m`, 0.9, 2)] });
const image = (smallGb: number): SolverRole => ({ role: "image", critical: false, priority: 1, residency: "onDemand", candidates: [model("img-s", smallGb, 1), model("img-l", 9, 2)] });
const critical = [chat, speech("stt"), speech("tts"), speech("embed")];

const at = (result: ReturnType<typeof solve>, role: string) => result.placements.find((placement) => placement.role === role);

test("a laptop alone puts the larger chat model on its card and speech on the processor", () => {
  const plan = planFit([laptop, ram], critical);
  expect(plan.full.ok).toBe(true);
  expect(at(plan.full, "chat")).toMatchObject({ candidateId: "chat-m", deviceId: "gpu0" });
  expect(at(plan.full, "stt")?.deviceId).toBe("cpu");
  expect(plan.guaranteed.placements).toEqual(plan.full.placements);
});

test("picture generation that fits beside chat only shrinks chat, and the reason names it", () => {
  const plan = planFit([laptop, ram], [...critical, image(3)]);
  expect(at(plan.full, "chat")?.candidateId).toBe("chat-s");
  expect(at(plan.full, "image")).toMatchObject({ candidateId: "img-s", deviceId: "gpu0", state: "onDemand" });
  expect(plan.reasons.some((line) => line.startsWith("chat: chat-m becomes chat-s") && line.includes("image sets aside"))).toBe(true);
});

test("picture generation that does not fit beside the smallest chat is unavailable, never taken from chat", () => {
  const plan = planFit([laptop, ram], [...critical, image(6.5)]);
  expect(at(plan.full, "image")).toBeUndefined();
  expect(plan.full.unavailable.map((entry) => entry.role)).toEqual(["image"]);
  expect(at(plan.full, "chat")?.candidateId).toBe("chat-m");
});

test("an 8 GB external card takes pictures and leaves chat alone; unplugged, pictures go away and chat stays", () => {
  const plan = planFit([laptop, ram, egpu("e1", 8)], [...critical, image(3)]);
  expect(at(plan.full, "image")).toMatchObject({ deviceId: "e1", candidateId: "img-s" });
  expect(at(plan.full, "chat")?.candidateId).toBe("chat-m");
  expect(at(plan.guaranteed, "image")).toBeUndefined();
  expect(at(plan.guaranteed, "chat")?.candidateId).toBe("chat-m");
  expect(plan.reasons.some((line) => line.includes("stops when it is unplugged"))).toBe(true);
});

test("a 24 GB external card upgrades pictures and never moves critical roles onto it", () => {
  const plan = planFit([laptop, ram, egpu("big", 24)], [...critical, image(3)]);
  expect(at(plan.full, "image")).toMatchObject({ deviceId: "big", candidateId: "img-l" });
  expect(plan.full.placements.filter((placement) => placement.deviceId === "big").map((placement) => placement.role)).toEqual(["image"]);
});

test("two external cards each get their own bar, and a model never spans them", () => {
  const music: SolverRole = { role: "music", critical: false, priority: 1, residency: "resident", candidates: [model("music-s", 6, 1)] };
  const plan = planFit([laptop, ram, egpu("e1", 8), egpu("e2", 8)], [...critical, image(6), music]);
  const used = plan.full.devices.filter((device) => device.kind === "external");
  expect(used).toHaveLength(2);
  for (const device of used) expect(device.residentBytes + device.reserveBytes).toBeLessThanOrEqual(device.usableBytes);
  expect(at(plan.full, "image")?.deviceId).not.toBe(at(plan.full, "music")?.deviceId);
});

test("when the critical roles do not fit even at the smallest models, it says which and by how much", () => {
  const tiny: SolverDevice = { id: "gpu0", name: "Small GPU", kind: "internal", usableBytes: g(2), bandwidthBytesPerSec: g(400) };
  const plan = planFit([tiny, { ...ram, usableBytes: g(1) }], critical);
  expect(plan.full.ok).toBe(false);
  expect(plan.full.shortfalls[0]).toMatchObject({ role: "chat", neededBytes: g(3.4) });
  expect(plan.reasons.some((line) => line.startsWith("Does not fit"))).toBe(true);
});

test("a pinned model is the only rung, and a pin that cannot fit is a shortfall", () => {
  const plan = planFit([laptop, ram], [{ ...chat, pin: "chat-l" }, speech("stt")]);
  expect(plan.full.ok).toBe(false);
  expect(plan.full.shortfalls[0]?.role).toBe("chat");
});

test("the speed floor keeps a large model off the processor", () => {
  const cpuOnly: SolverDevice = { ...ram, usableBytes: g(30), bandwidthBytesPerSec: g(20) };
  const plan = planFit([cpuOnly], [{ ...chat, cpuAllowed: true, speedFloorTps: 10 }]);
  // 20 GB/s over 2.5 GB of weights is 8 tokens a second, under the floor of 10, so nothing is fast enough and chat is short.
  expect(plan.full.ok).toBe(false);
  const relaxed = planFit([cpuOnly], [{ ...chat, cpuAllowed: true, speedFloorTps: 4 }]);
  expect(at(relaxed.full, "chat")?.candidateId).toBe("chat-m");
});

test("every device's use adds up and never exceeds its budget", () => {
  const plan = planFit([laptop, ram, egpu("e1", 8)], [...critical, image(3)]);
  for (const result of [plan.full, plan.guaranteed]) {
    for (const device of result.devices) {
      expect(device.residentBytes + device.reserveBytes + device.freeBytes).toBe(device.usableBytes);
      expect(device.freeBytes).toBeGreaterThanOrEqual(0);
    }
  }
});
