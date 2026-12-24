// CALLTIME-LOG-01: the Stack's one writer of call-time records (see
// callTimeRecords.ts for the shape and the privacy rule). Local file only,
// kept seven days, pruned at startup and once a day. Never sent anywhere.
import { join } from "node:path";
import { dataDir } from "@/lib/paths";
import { appendCallTime, buildCallTimeRecord, pruneCallTimes, type CallTimeInput } from "@/lib/callTimeRecords";

let dirOverride: string | null = null;
export const callTimesDir = (): string => dirOverride ?? join(dataDir, "calltimes");
/** For the suite: a folder of its own (null puts it back). */
export function __setCallTimesDirForTests(path: string | null): void { dirOverride = path; }

/** Writes one record. Never throws and never waits on anything but a small local append. */
export function recordCall(input: CallTimeInput): void {
  try { appendCallTime(callTimesDir(), buildCallTimeRecord(input)); } catch { /* the record is a nicety; the call is the point */ }
}

/** Old day files go now and then once a day. Returns the stop function. */
export function startCallTimes(): () => void {
  pruneCallTimes(callTimesDir());
  const timer = setInterval(() => pruneCallTimes(callTimesDir()), 24 * 3_600_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
