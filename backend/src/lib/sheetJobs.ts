// SHEET-ASYNC-01: background sheet jobs. A sheet is one picture-edit run per panel, each a minute or more on a shared GPU, so a caller that will not wait (`wait` 0)
// gets a sheet job id at once and polls it. Held in memory (Home's own restart does not lose it; a Stack restart does, and the caller then makes the sheet again).
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/log";
import type { StackMakeResult } from "@maipai/spec/stack/ts/stack-make.js";

/** What a running sheet gets: its id, the longest it waits for one panel, and a way to report progress. */
export interface SheetRun { id: string; panelWaitMs: number; progress(result: StackMakeResult): void; /** Waits between a panel's tries (a test seam). */ pause(ms: number): Promise<void> }

const KEEP_MS = 60 * 60_000;
const PANEL_WAIT_MS = 20 * 60_000;
interface Held { result: StackMakeResult; at: number }
const jobs = new Map<string, Held>();
let pauseOverride: number | null = null;
/** Test seam: the pause between a panel's tries. */
export function __setSheetPauseForTests(ms: number | null): void { pauseOverride = ms; }

function prune(now: number): void { for (const [id, held] of jobs) if (now - held.at > KEEP_MS && (held.result.state === "done" || held.result.state === "failed")) jobs.delete(id); }

export function startSheetJob(first: (id: string) => StackMakeResult, run: (run: SheetRun) => Promise<StackMakeResult>): string {
  prune(Date.now());
  const id = `sheet-${randomUUID()}`;
  jobs.set(id, { result: first(id), at: Date.now() });
  const progress = (result: StackMakeResult) => { jobs.set(id, { result, at: Date.now() }); };
  void run({ id, panelWaitMs: PANEL_WAIT_MS, progress, pause: (ms) => new Promise((resolve) => setTimeout(resolve, pauseOverride ?? ms)) }).then(progress, (error) => {
    const base = jobs.get(id)?.result ?? first(id);
    logger.appendLine(JSON.stringify({ event: "sheet.failed", id, message: error instanceof Error ? error.message : String(error) }));
    progress({ ...base, state: "failed", status: "The sheet could not be finished. Try again." } as StackMakeResult);
  });
  return id;
}

export function getSheetJob(id: string): StackMakeResult | null { return jobs.get(id)?.result ?? null; }
