// SHEET-ASYNC-01: a sheet job that throws still tells the caller to try again, and the reason goes to the log.
import { afterEach, expect, spyOn, test } from "bun:test";
import { logger } from "@/lib/log";
import { getSheetJob, startSheetJob } from "@/lib/sheetJobs";
import type { StackMakeResult } from "@maipai/spec/stack/ts/stack-make.js";

let spy: ReturnType<typeof spyOn> | null = null;
afterEach(() => { spy?.mockRestore(); spy = null; });

test("a failed sheet job is logged with its reason and reports a retry message", async () => {
  const lines: string[] = [];
  spy = spyOn(logger, "appendLine").mockImplementation((line: string) => { lines.push(line); });
  const first = (id: string) => ({ id, state: "running", status: "Working." }) as unknown as StackMakeResult;
  const id = startSheetJob(first, async () => { throw new Error("panel 2 ran out of memory"); });
  for (let i = 0; i < 50 && getSheetJob(id)?.state !== "failed"; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(getSheetJob(id)?.state).toBe("failed");
  expect(getSheetJob(id)?.status).toContain("Try again");
  const line = lines.map((l) => JSON.parse(l) as { event?: string; id?: string; message?: string }).find((l) => l.event === "sheet.failed");
  expect(line).toMatchObject({ id, message: "panel 2 ran out of memory" });
});
