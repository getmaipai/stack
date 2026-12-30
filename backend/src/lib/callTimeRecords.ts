// CALLTIME-LOG-01: the shape, the write, the retention and the summary of the
// local call-time records. One record per call the Stack serves, in
// `<data>/calltimes/YYYY-MM-DD.jsonl`. Pure file work with no import of the
// data layout, so `scripts/calltimes.ts` can read a folder on its own.
//
// Privacy (hard): the record has only the keys below. The two names must look
// like a code-defined name (letters, digits, dot, dash, underscore, at most 40
// characters), otherwise they are written as "other"; the numbers are seconds.
// Never picture bytes, prompt text, file names, person names, headers or tokens.
// The file never leaves the machine and is deleted after seven days.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "@/lib/fs";
import { join } from "node:path";

export type CallOutcome = "ok" | "error" | "cancelled";
export const CALL_OUTCOMES: readonly CallOutcome[] = ["ok", "error", "cancelled"];
/** The only keys a record has. */
export const CALL_TIME_KEYS = ["at", "operation", "role", "wall_s", "queue_s", "frozen_s", "outcome"] as const;
export const CALL_TIME_RETENTION_DAYS = 7;

/** One call. `wall_s` runs from the submit (or the request) to its end; `queue_s` is the part of it spent waiting in line before work began; `frozen_s` is the part spent stopped by the heavy-job gate. Working time is wall minus queue minus frozen. */
export interface CallTimeRecord { at: string; operation: string; role: string; wall_s: number; queue_s: number; frozen_s: number; outcome: CallOutcome; }
export interface CallTimeInput { operation: string; role: string; wallMs: number; queueMs: number; frozenMs: number; outcome: CallOutcome; }

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
/** A name that is safe to write; anything else is "other". */
export function callTimeName(value: unknown): string { return typeof value === "string" && NAME.test(value) ? value : "other"; }
const seconds = (ms: number): number => Number.isFinite(ms) && ms > 0 ? Math.round(Math.min(ms, 30 * 86_400_000) / 10) / 100 : 0;

export function buildCallTimeRecord(input: CallTimeInput, now: Date = new Date()): CallTimeRecord {
  const wall = seconds(input.wallMs);
  return {
    at: now.toISOString(), operation: callTimeName(input.operation), role: callTimeName(input.role), wall_s: wall,
    queue_s: Math.min(seconds(input.queueMs), wall), frozen_s: Math.min(seconds(input.frozenMs), wall),
    outcome: CALL_OUTCOMES.includes(input.outcome) ? input.outcome : "error",
  };
}

const dayName = (date: Date): string => date.toISOString().slice(0, 10);

/** Appends one record to its day's file. Never throws: a folder that cannot be written costs the record, never the call. Returns whether it was written. */
export function appendCallTime(dir: string, record: CallTimeRecord): boolean {
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, `${record.at.slice(0, 10)}.jsonl`), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}

const FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
/** Removes day files more than seven days old (by the day in the file name). Returns how many went. Never throws. */
export function pruneCallTimes(dir: string, now: Date = new Date()): number {
  let removed = 0;
  try {
    const cutoff = dayName(new Date(now.getTime() - CALL_TIME_RETENTION_DAYS * 86_400_000));
    for (const name of readdirSync(dir)) {
      const match = FILE.exec(name);
      if (match && match[1]! < cutoff) { try { rmSync(join(dir, name), { force: true }); removed++; } catch { /* next time */ } }
    }
  } catch { /* no folder yet */ }
  return removed;
}

const valid = (value: unknown): value is CallTimeRecord => {
  const record = value as Record<string, unknown> | null;
  return !!record && typeof record === "object" && typeof record.at === "string" && typeof record.operation === "string" && typeof record.role === "string"
    && typeof record.wall_s === "number" && typeof record.queue_s === "number" && typeof record.frozen_s === "number" && CALL_OUTCOMES.includes(record.outcome as CallOutcome);
};

/** Records from the day files between `from` and `to` (YYYY-MM-DD, both inclusive, either may be left out). A bad line is skipped. */
export function readCallTimes(dir: string, from?: string, to?: string): CallTimeRecord[] {
  const out: CallTimeRecord[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir).sort(); } catch { return out; }
  for (const name of names) {
    const match = FILE.exec(name);
    if (!match || (from && match[1]! < from) || (to && match[1]! > to)) continue;
    let text = ""; try { text = readFileSync(join(dir, name), "utf8"); } catch { continue; }
    for (const line of text.split("\n")) { if (!line) continue; try { const parsed = JSON.parse(line); if (valid(parsed)) out.push(parsed); } catch { /* skip */ } }
  }
  return out;
}

export interface Stat { median: number; p95: number; }
export interface CallTimeRow { operation: string; role: string; count: number; wall: Stat; queue: Stat; frozen: Stat; errors: number; cancelled: number; }

const round = (n: number): number => Math.round(n * 100) / 100;
function stat(values: number[]): Stat {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return { median: 0, p95: 0 };
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { median: round(median), p95: round(sorted[Math.max(0, Math.ceil(0.95 * sorted.length) - 1)]!) };
}

/** Count, median and 95th percentile (nearest rank) of wall, queue and frozen seconds per operation and role. */
export function summarizeCallTimes(records: CallTimeRecord[]): CallTimeRow[] {
  const groups = new Map<string, CallTimeRecord[]>();
  for (const record of records) { const key = `${record.operation}\u0000${record.role}`; const list = groups.get(key) ?? []; list.push(record); groups.set(key, list); }
  return [...groups.values()].map((list) => ({
    operation: list[0]!.operation, role: list[0]!.role, count: list.length,
    wall: stat(list.map((r) => r.wall_s)), queue: stat(list.map((r) => r.queue_s)), frozen: stat(list.map((r) => r.frozen_s)),
    errors: list.filter((r) => r.outcome === "error").length, cancelled: list.filter((r) => r.outcome === "cancelled").length,
  })).sort((a, b) => a.operation.localeCompare(b.operation) || a.role.localeCompare(b.role));
}

/** The summary as a plain text table (seconds: median / p95). */
export function formatCallTimes(rows: CallTimeRow[]): string {
  const cell = (s: Stat) => `${s.median}/${s.p95}`;
  const lines = [["operation", "role", "count", "wall m/p95", "queue m/p95", "frozen m/p95", "err", "cancel"], ...rows.map((r) => [r.operation, r.role, String(r.count), cell(r.wall), cell(r.queue), cell(r.frozen), String(r.errors), String(r.cancelled)])];
  const widths = lines[0]!.map((_, i) => Math.max(...lines.map((line) => line[i]!.length)));
  return lines.map((line) => line.map((value, i) => value.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}
