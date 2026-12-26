import { beforeEach, expect, test } from "bun:test";
import { FitWatcher, assignmentsFor, type WatchDeps } from "@/lib/fitWatch";
import { __resetAssignmentsForTests, assignmentEnv } from "@/lib/fitAssignment";
import { parseCards, type GpuCard } from "@/lib/gpuProbe";

const CSV_BOTH = `0, RTX 2070 Super, 00000000:01:00.0, 8192, 5, 406, Disabled, GPU-internal
1, RTX 3070, 00000000:0B:00.0, 8192, 1, 350, Disabled, GPU-egpu`;
const CSV_ONE = CSV_BOTH.split("\n")[0]!;
const facts = (bus: string) => ({ realPath: bus, removable: bus.includes(":0B:") ? ["removable"] : [] });
let cards: GpuCard[] = [];
let calls: string[] = [];
let events: Array<[string, Record<string, unknown>]> = [];
const features = ["chat", "stt", "voice", "embeddings", "pictures"];

function watcher(): FitWatcher {
  const deps: WatchDeps = {
    probe: async () => cards, applied: () => ({ features, pins: {} }), intervalMs: 1_000_000,
    restart: async (role) => { calls.push(`restart:${role}`); }, loadModel: async (role, model) => { calls.push(`load:${role}:${model}`); },
    emit: (id, data) => { events.push([id, data]); },
  };
  return new FitWatcher(deps);
}
beforeEach(() => { __resetAssignmentsForTests(); calls = []; events = []; });

test("plugging the eGPU in moves pictures onto it and says so; unplugging reports them gone and leaves chat alone", async () => {
  cards = parseCards(CSV_ONE, facts);
  const w = watcher();
  expect(await w.tick()).toBe(false);
  expect(assignmentEnv("image")).toEqual({});
  cards = parseCards(CSV_BOTH, facts);
  expect(await w.tick()).toBe(true);
  expect(events.map(([id]) => id)).toContain("fit.devices_changed");
  const plugged = events.find(([id, d]) => id === "fit.role_moved" && d.feature === "pictures");
  expect(plugged?.[1].reason).toContain("RTX 3070");
  expect(assignmentEnv("image")).toMatchObject({ CUDA_VISIBLE_DEVICES: "GPU-egpu" });
  expect(calls).toContain("restart:image");
  events = []; calls = [];
  cards = parseCards(CSV_ONE, facts);
  expect(await w.tick()).toBe(true);
  const gone = events.find(([id, d]) => id === "fit.role_moved" && d.feature === "pictures");
  expect(gone?.[1].to).toBeNull();
  expect(calls).not.toContain("restart:chat");
  expect(events.find(([id]) => id === "fit.devices_changed")?.[1].guaranteed_ok).toBe(true);
});

test("an unchanged device list does nothing", async () => {
  cards = parseCards(CSV_BOTH, facts);
  const w = watcher();
  await w.tick();
  expect(await w.tick()).toBe(false);
  expect(events).toHaveLength(0);
});

test("assignments pin a role to its card by driver identity and the processor to none", () => {
  const c = parseCards(CSV_BOTH, facts);
  const map = assignmentsFor({ placements: [{ role: "chat", device_id: c[0]!.id }, { role: "stt", device_id: "cpu" }] } as never, c);
  expect(map.get("chat")).toEqual({ kind: "gpu", uuid: "GPU-internal" });
  expect(map.get("stt")).toEqual({ kind: "cpu" });
});

test("a plan that throws on the tick that sees a change is retried on the next tick, not lost", async () => {
  cards = parseCards(CSV_ONE, facts);
  const w = watcher();
  await w.tick();
  const real = (w as unknown as { plan: (...a: unknown[]) => Promise<unknown> }).plan;
  let fail = true;
  (w as unknown as { plan: (...a: unknown[]) => Promise<unknown> }).plan = function (this: unknown, ...a: unknown[]) { if (fail) { fail = false; throw new Error("probe hiccup"); } return real.apply(this, a); };
  cards = parseCards(CSV_BOTH, facts);
  expect(await w.tick()).toBe(false);
  expect(events).toHaveLength(0);
  expect(await w.tick()).toBe(true);
  expect(events.map(([id]) => id)).toContain("fit.devices_changed");
}, 30_000);
