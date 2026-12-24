/**
 * CALLTIME-LOG-01: summarise the Stack's local call-time records.
 *
 *   bun scripts/calltimes.ts [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--dir <folder>] [--json]
 *
 * Prints, per operation and role, the count and the median / 95th percentile of
 * wall, queue and frozen seconds. The folder defaults to
 * `$STACK_DATA_DIR/calltimes`. Read-only: it changes nothing.
 */
import { join } from "node:path";
import { formatCallTimes, readCallTimes, summarizeCallTimes } from "../backend/src/lib/callTimeRecords";

const args = process.argv.slice(2);
const value = (name: string): string | undefined => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const dir = value("--dir") ?? join(process.env.STACK_DATA_DIR ?? join(import.meta.dir, "..", "data"), "calltimes");
const rows = summarizeCallTimes(readCallTimes(dir, value("--from"), value("--to")));
console.log(args.includes("--json") ? JSON.stringify(rows, null, 2) : rows.length ? formatCallTimes(rows) : "No call-time records in that range.");
