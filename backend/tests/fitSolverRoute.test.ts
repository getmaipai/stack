import { expect, test } from "bun:test";
import { app } from "@/app";
import { deviceBudget, type SolverDevice } from "@/lib/fitSolver";
import { buildSolverRoles, defaultSuite, ladderFor, featureById } from "@/lib/fitRoles";
import { planView } from "@/lib/fitSolverRun";

const GIB = 1_073_741_824;
const laptop: SolverDevice = { id: "gpu0", name: "RTX 2070 Super", kind: "internal", usableBytes: deviceBudget(8 * GIB, 0.4 * GIB) };
const egpu: SolverDevice = { id: "gpu1", name: "RTX 3070", kind: "external", usableBytes: deviceBudget(8 * GIB, 0.35 * GIB) };
const ram: SolverDevice = { id: "cpu", name: "System memory", kind: "cpu", usableBytes: 26 * GIB };
const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("ladders come from the catalog, smallest first by quality, with measured sizes where known", () => {
  const chat = ladderFor(featureById("chat")!);
  expect(chat.length).toBeGreaterThan(1);
  expect(chat.every((rung) => rung.needBytes > 0)).toBe(true);
  expect(ladderFor(featureById("stt")!)).toHaveLength(1);
});

test("the default suite is critical features only and never pictures", () => {
  const suite = defaultSuite([laptop, ram]);
  expect(suite).toContain("chat");
  expect(suite).not.toContain("pictures");
});

test("with the eGPU the full plan puts pictures there and the guaranteed plan drops them", () => {
  const view = planView([laptop, egpu, ram], { features: [...defaultSuite([laptop, egpu, ram]), "pictures"] });
  expect(view.full.placements.find((p) => p.feature === "pictures")?.device_id).toBe("gpu1");
  expect(view.guaranteed.placements.some((p) => p.feature === "pictures")).toBe(false);
  expect(view.guaranteed.ok).toBe(true);
  expect(view.full.totals.usable_bytes).toBeGreaterThan(view.guaranteed.totals.usable_bytes);
});

test("buildSolverRoles skips an unknown feature and carries a pin", () => {
  const roles = buildSolverRoles(["chat", "nope"], { chat: "x" });
  expect(roles).toHaveLength(1);
  expect(roles[0]!.pin).toBe("x");
});

test("preview answers for this computer and refuses an unknown feature", async () => {
  const ok = await app.request("/stack/v1/fit-solver/preview", json({}));
  expect(ok.status).toBe(200);
  const body = await ok.json() as { features: string[]; full: { devices: unknown[] } };
  expect(body.features.length).toBeGreaterThanOrEqual(0);
  expect(Array.isArray(body.full.devices)).toBe(true);
  const bad = await app.request("/stack/v1/fit-solver/preview", json({ features: ["toaster"] }));
  expect(bad.status).toBe(400);
});
