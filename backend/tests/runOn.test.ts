import { beforeEach, expect, test } from "bun:test";
import { app } from "@/app";
import { deviceBudget, planFit, type SolverCandidate, type SolverDevice, type SolverRole } from "@/lib/fitSolver";
import { planView } from "@/lib/fitSolverRun";
import { __resetRunOnForTests } from "@/lib/runOn";
import { __resetRunOnReportForTests } from "@/lib/runOnReport";
import { __resetSettingsForTests, updateSettings } from "@/settings";

const GIB = 1_073_741_824;
const g = (n: number): number => Math.round(n * GIB);
const model = (id: string, gbNeed: number, quality: number): SolverCandidate => ({ id, label: id, needBytes: g(gbNeed), quality });
const laptop: SolverDevice = { id: "gpu0", name: "Laptop GPU", kind: "internal", usableBytes: deviceBudget(g(8), g(0.5)) };
const laptop2: SolverDevice = { id: "gpu2", name: "Second GPU", kind: "internal", usableBytes: deviceBudget(g(8), g(0.5)) };
const ram: SolverDevice = { id: "cpu", name: "System memory", kind: "cpu", usableBytes: g(20) };
const egpu = (total = 8): SolverDevice => ({ id: "e1", name: "External GPU", kind: "external", usableBytes: deviceBudget(g(total), 0) });
const chat = (extra: Partial<SolverRole> = {}): SolverRole => ({ role: "chat", label: "Chat", critical: true, priority: 10, residency: "resident", candidates: [model("chat-s", 3.4, 1), model("chat-m", 6, 2), model("chat-l", 17.5, 3)], ...extra });
const stt = (extra: Partial<SolverRole> = {}): SolverRole => ({ role: "stt", label: "Listening", critical: true, priority: 5, residency: "resident", cpuAllowed: true, prefersCpu: true, candidates: [model("stt-s", 0.3, 1)], ...extra });
const image = (extra: Partial<SolverRole> = {}): SolverRole => ({ role: "image", label: "Pictures", critical: false, priority: 1, residency: "onDemand", candidates: [model("img-s", 3, 1), model("img-l", 9, 2)], ...extra });
const at = (result: ReturnType<typeof planFit>["full"], role: string) => result.placements.find((p) => p.role === role);

test("internal puts a role on an internal card, never on the processor or an external card", () => {
  const plan = planFit([laptop, ram, egpu()], [stt({ runOn: "internal" })]);
  expect(at(plan.full, "stt")).toMatchObject({ deviceId: "gpu0", runOn: "internal" });
  expect(plan.full.runOnUnmet).toEqual([]);
});

test("cpu puts a speech role on the processor and refuses a role that cannot run there, with the reason", () => {
  const plan = planFit([laptop, ram], [chat({ runOn: "cpu" }), stt({ runOn: "cpu" })]);
  expect(at(plan.full, "stt")?.deviceId).toBe("cpu");
  expect(at(plan.full, "chat")?.deviceId).toBe("gpu0");
  expect(plan.full.runOnUnmet).toHaveLength(1);
  expect(plan.full.runOnUnmet[0]).toMatchObject({ role: "chat", requested: "cpu", gotDeviceId: "gpu0" });
  expect(plan.full.runOnUnmet[0]!.reason).toContain("cannot run on the processor");
});

test("a named card places the role there", () => {
  const plan = planFit([laptop, laptop2, ram], [chat({ runOn: "device:gpu2" })]);
  expect(at(plan.full, "chat")?.deviceId).toBe("gpu2");
});

test("a pin that does not fit falls back, says so, and leaves the other roles alone", () => {
  const plan = planFit([laptop, ram, egpu(24)], [chat(), image({ runOn: "internal", candidates: [model("img-s", 8, 1)] })]);
  expect(plan.full.runOnUnmet).toHaveLength(1);
  expect(plan.full.runOnUnmet[0]!.reason).toContain("could not run on the internal GPU");
  expect(plan.full.runOnUnmet[0]!.reason).toContain("External GPU");
  expect(at(plan.full, "image")?.deviceId).toBe("e1");
  expect(at(plan.full, "chat")?.deviceId).toBe("gpu0");
  expect(plan.full.ok).toBe(true);
});

test("an optional role pinned external with the card unplugged is unavailable, not moved, and the pin is kept for later", () => {
  const plan = planFit([laptop, ram], [chat(), image({ runOn: "external" })]);
  expect(at(plan.full, "image")).toBeUndefined();
  expect(plan.full.unavailable.find((entry) => entry.role === "image")?.reason).toContain("not available");
  expect(plan.full.runOnUnmet[0]).toMatchObject({ role: "image", requested: "external", gotDeviceId: null });
  const back = planFit([laptop, ram, egpu()], [chat(), image({ runOn: "external" })]);
  expect(at(back.full, "image")?.deviceId).toBe("e1");
  expect(back.full.runOnUnmet).toEqual([]);
});

test("a critical role pinned external without the acknowledgement is refused by the solver and breaks the guaranteed plan", () => {
  const plan = planFit([laptop, ram, egpu()], [chat({ runOn: "external" })]);
  expect(plan.guaranteed.ok).toBe(false);
  expect(plan.full.ok).toBe(false);
  expect(plan.full.runOnUnmet[0]!.reason).toContain("stops whenever that card is unplugged");
});

test("a critical role pinned external with the acknowledgement runs there, is unavailable when the card is removed, and the guaranteed plan stays ok", () => {
  const plan = planFit([laptop, ram, egpu()], [chat({ runOn: "external", runOnAck: true })]);
  expect(at(plan.full, "chat")).toMatchObject({ deviceId: "e1", runOn: "external" });
  expect(at(plan.guaranteed, "chat")).toBeUndefined();
  expect(plan.guaranteed.unavailable.some((entry) => entry.role === "chat")).toBe(true);
  expect(plan.guaranteed.ok).toBe(true);
  expect(plan.reasons.some((line) => line.includes("stops when it is unplugged"))).toBe(true);
  // Unplugged: the feature stops, it does not slide onto the laptop card.
  const unplugged = planFit([laptop, ram], [chat({ runOn: "external", runOnAck: true })]);
  expect(at(unplugged.full, "chat")).toBeUndefined();
  expect(unplugged.full.unavailable.some((entry) => entry.role === "chat")).toBe(true);
});

test("a pinned role squeezes another, and automatic everywhere changes nothing", () => {
  const auto = planFit([laptop, ram], [chat(), stt()]);
  const explicit = planFit([laptop, ram], [chat({ runOn: "auto" }), stt({ runOn: "auto" })]);
  expect(explicit.full.placements.map((p) => [p.role, p.candidateId, p.deviceId])).toEqual(auto.full.placements.map((p) => [p.role, p.candidateId, p.deviceId]));
  const pinned = planFit([laptop, ram], [chat(), stt({ runOn: "internal" })]);
  expect(at(pinned.full, "stt")?.deviceId).toBe("gpu0");
});

beforeEach(() => { __resetSettingsForTests(); __resetRunOnForTests(); __resetRunOnReportForTests(); });

test("planView reads the stored choice, a request overrides it, and offers only what this computer has", () => {
  updateSettings({ "stack.roles.stt.run_on": "internal" });
  const stored = planView([laptop, ram], { features: ["chat", "stt"] });
  expect(stored.full.placements.find((p) => p.feature === "stt")?.device_id).toBe("gpu0");
  const asked = planView([laptop, ram], { features: ["chat", "stt"], run_on: { stt: "cpu" } });
  expect(asked.full.placements.find((p) => p.feature === "stt")?.device_id).toBe("cpu");
  const row = stored.run_on.find((entry) => entry.feature === "stt")!;
  expect(row.value).toBe("internal");
  expect(row.options.map((option) => option.value)).toEqual(["auto", "internal", "cpu"]);
  expect(stored.run_on.find((entry) => entry.feature === "chat")!.options.map((o) => o.value)).toEqual(["auto", "internal"]);
  expect(planView([laptop, egpu(), ram], { features: ["chat"] }).run_on[0]!.options.map((o) => o.value)).toEqual(["auto", "internal", "external"]);
});

const put = (role: string, body: unknown) => app.request(`/stack/v1/roles/${role}/run-on`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("PUT stores the choice and answers with the plan; a bad choice and an unknown role are 400", async () => {
  const ok = await put("stt", { run_on: "internal" });
  expect(ok.status).toBe(200);
  const body = await ok.json() as { run_on: string; plan: { run_on: { feature: string; value: string }[] } };
  expect(body.run_on).toBe("internal");
  expect(body.plan.run_on.find((entry) => entry.feature === "stt")?.value).toBe("internal");
  expect((await put("stt", { run_on: "nowhere" })).status).toBe(400);
  expect((await put("coding", { run_on: "cpu" })).status).toBe(400);
});

test("PUT refuses a critical feature pinned external without the acknowledgement, and stores it with one", async () => {
  expect((await put("chat", { run_on: "external" })).status).toBe(409);
  expect((await put("chat", { run_on: "external", acknowledge_unplug_risk: true })).status).toBe(200);
  const view = await (await app.request("/stack/v1/fit-solver/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ features: ["chat"] }) })).json() as { run_on: { feature: string; value: string; acknowledged: boolean }[] };
  expect(view.run_on.find((entry) => entry.feature === "chat")).toMatchObject({ value: "external", acknowledged: true });
  expect((await put("chat", { run_on: "auto" })).status).toBe(200);
});

test("an unmet choice raises one health item and one event, not repeated, and clears when it is met", async () => {
  const { eventsAfter } = await import("@/lib/events");
  const { list } = await import("@/lib/health");
  const { reportRunOn } = await import("@/lib/runOnReport");
  const since = eventsAfter(0).at(-1)?.seq ?? 0;
  const unmet = planView([laptop, ram], { features: ["chat", "pictures"], run_on: { pictures: "external" } });
  reportRunOn(unmet); reportRunOn(unmet);
  expect(eventsAfter(since).filter((event) => event.id === ("fit.run_on_unmet" as never))).toHaveLength(1);
  expect(list().some((item) => item.code === "fit.run-on-unmet.pictures")).toBe(true);
  reportRunOn(planView([laptop, ram, egpu()], { features: ["chat", "pictures"], run_on: { pictures: "external" } }));
  expect(list().some((item) => item.code === "fit.run-on-unmet.pictures")).toBe(false);
});
