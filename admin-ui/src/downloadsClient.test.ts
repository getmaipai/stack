import { expect, test } from "bun:test";
import { downloadsFromJobs } from "./downloadsClient";
import type { JobRow } from "./downloadsClient";

const job = (over: Partial<JobRow>): JobRow => ({ id: "j", kind: "model.install", state: "running", percent: 10, completedBytes: 1, totalBytes: 10, status: "downloading", input: null, ...over });

test("keeps open downloads only and says which can be paused", () => {
  const rows = downloadsFromJobs([
    job({ id: "a", items: [{ label: "qwen.gguf" }], bytesPerSecond: 5e6 }),
    job({ id: "b", kind: "engine.install", input: { engine: "omlx-env" } }),
    job({ id: "c", state: "done" }),
    job({ id: "d", kind: "image.generate" }),
    job({ id: "e", state: "paused", items: [{ label: "x.bin" }, { label: "y.bin" }], bytesPerSecond: 5e6 }),
  ]);
  expect(rows.map((r) => [r.id, r.label, r.canPause, r.bytesPerSecond])).toEqual([["a", "qwen.gguf", true, 5e6], ["b", "omlx-env", false, null], ["e", "x.bin +1", true, null]]);
});
