import { afterEach, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { dataDir } from "@/lib/paths";
import { FindObjectsService, type FindObjectsDeps, type FindObjectsWorker } from "@/find/objects";

const JPEG = new Uint8Array([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
let spawned = 0;
afterEach(() => { spawned = 0; });

function build(reply = [{ query: "parcel", score: 0.9, box: [10, 20, 90, 80] }]) {
  const calls: string[][] = [];
  const deps: FindObjectsDeps = {
    supported: () => true,
    ensureEnvironment: async () => {},
    modelPath: () => "/verified/owlv2",
    tokenizerPath: () => "/verified/owlv2-tokenizer.json",
    hold: async () => ({ release() {} }),
    spawn: async (): Promise<FindObjectsWorker> => {
      spawned += 1;
      let end!: (code: number) => void;
      const exited = new Promise<number>((done) => { end = done; });
      return { exited, kill: () => end(143), request: async (_model, _tokenizer, _jpeg, queries) => { calls.push(queries); return { ok: true, objects: reply.map((o) => ({ ...o, box: o.box as [number, number, number, number] })), width: 100, height: 100, ms: 42 }; } };
    },
    now: () => 1_000_000,
    log: () => {},
  };
  return { service: new FindObjectsService(deps), calls };
}

test("find validates JPEG and queries, caps queries, normalizes boxes, filters scores and leaves no pictures on disk", async () => {
  const { service, calls } = build([
    { query: "parcel", score: 0.9, box: [10, 20, 90, 80] },
    { query: "van", score: 0.1, box: [1, 1, 2, 2] },
  ]);
  const before = readdirSync(dataDir, { recursive: true }).map(String).sort();
  const result = await service.find("robot-a", JPEG, ["parcel", "delivery van"], 0.2);
  expect(result.objects).toEqual([{ query: "parcel", score: 0.9, box: [0.1, 0.2, 0.9, 0.8] }]);
  expect(calls).toEqual([["parcel", "delivery van"]]);
  expect(readdirSync(dataDir, { recursive: true }).map(String).sort()).toEqual(before);
  for (const queries of [[], Array.from({ length: 9 }, () => "box parcel"), ["x"], ["bad!query"]]) {
    await expect(service.find("robot-a", JPEG, queries)).rejects.toMatchObject({ status: 422 });
  }
  try { await service.find("robot-a", new Uint8Array([1, 2, 3, 4]), ["parcel"]); throw new Error("expected JPEG refusal"); } catch (error) { expect(error).toMatchObject({ status: 415 }); }
  service.stop();
});

test("the worker never receives more than eight queries", async () => {
  const { service, calls } = build([]);
  await expect(service.find("robot-a", JPEG, Array.from({ length: 9 }, () => "parcel"))).rejects.toMatchObject({ status: 422 });
  expect(calls).toEqual([]);
  expect(spawned).toBe(0);
  service.stop();
});

test("box conversion and non maximum suppression are stable", async () => {
  const { boxesToFractions, nms } = await import("@/find/objects");
  expect(boxesToFractions([{ query: "box", score: 0.8, box: [10, 20, 90, 80] }], 100, 100)[0]!.box).toEqual([0.1, 0.2, 0.9, 0.8]);
  expect(nms([
    { query: "box", score: 0.8, box: [0, 0, 10, 10] },
    { query: "box", score: 0.7, box: [1, 1, 9, 9] },
  ])).toHaveLength(1);
});
