import { afterEach, expect, spyOn, test } from "bun:test";
import { stopWarmWorkers } from "@/daemon";
import { stems, type StemsDeps } from "@/stems/stems";
import { beats } from "@/beats/beats";

afterEach(() => { stems.useDeps(null); });

function fakeStems(kills: { count: number }): StemsDeps {
  return { supported: () => true, installed: () => true, ensure: async () => {}, runtime: (model: any) => ({ model, checkpoints: ["x"], checkpointHashes: [], config: "y", configHash: "h", ffmpeg: "z" }),
    spawn: async () => ({ exited: new Promise<number>(() => {}), kill: () => { kills.count += 1; }, send: async () => ({ files: [], ms: 1 }) }) } as unknown as StemsDeps;
}

test("a shutdown kills a warm stems worker instead of leaving it to its idle timer", async () => {
  const kills = { count: 0 };
  stems.useDeps(fakeStems(kills));
  await stems.run({ id: "shutdown-1", source: "/tmp/none.m4a", outputs: {} as never, maxSeconds: 10, model: "htdemucs" }, () => {});
  expect(kills.count).toBe(0);
  stopWarmWorkers();
  expect(kills.count).toBe(1);
});

test("one worker failing to stop does not stop the others from being stopped", async () => {
  const kills = { count: 0 };
  stems.useDeps(fakeStems(kills));
  await stems.run({ id: "shutdown-2", source: "/tmp/none.m4a", outputs: {} as never, maxSeconds: 10, model: "htdemucs" }, () => {});
  const broken = spyOn(beats, "stop").mockImplementation(() => { throw new Error("stop failed"); });
  try { stopWarmWorkers(); } finally { broken.mockRestore(); }
  expect(kills.count).toBe(1);
});
