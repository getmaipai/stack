// The Stack's one logger instance over core's createLogger: the file is
// <data>/logs/stack.log, rotated by size and age, secrets redacted.
import { createLogger } from "@maipai/core/src/log";
import { format } from "node:util";
import { logsDir } from "@/lib/paths";
import { blockedClassFor } from "@/lib/classGuard";

const baseLogger = createLogger(logsDir, "stack");

// DATA-LOCATION-STACK: a recorded logs folder that is missing (its drive
// unplugged) is never created; lines go to stdout only until it is back.
function appendIfLogsReady(line: string): void { if (!blockedClassFor(logsDir)) baseLogger.appendLine(line); }
const MIRROR_KEY = "__stackConsoleMirror";
function installConsoleMirror(): void {
  const state = globalThis as typeof globalThis & Record<string, boolean | undefined>;
  if (state[MIRROR_KEY]) return;
  state[MIRROR_KEY] = true;
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[method].bind(console) as (...args: unknown[]) => void;
    console[method] = (...args: unknown[]) => { original(...args); appendIfLogsReady(format(...args)); };
  }
}

/** A JSON event line (`{"event":...}`) gets its time appended as `"at":"<ISO>"`, so a day's events can be counted later
 * (`lib/dailyResources.ts`). Appended at the end, so every existing prefix and substring of a line stays as it was. */
export function stampEventLine(line: string, now: Date = new Date()): string {
  return line.startsWith("{\"event\":") && line.endsWith("}") && !line.includes("\"at\":") ? `${line.slice(0, -1)},"at":"${now.toISOString()}"}` : line;
}

export const logger = { ...baseLogger, appendLine: (line: string) => appendIfLogsReady(stampEventLine(line)), installConsoleMirror };

/** Closed event names and fields used for Home mode audit records. These
 * records never carry text, process names or model names. */
export const STACK_LOG_EVENT_REGISTRY = {
  home_mode_switch_started: {},
  home_mode_switch_done: {},
  home_mode_switch_failed: { reason: ["unavailable", "start_failed", "check_failed", "stop_failed", "rollback_failed"] as const },
  home_mode_self_test: {},
} as const;
export type StackHomeModeLogEvent = keyof typeof STACK_LOG_EVENT_REGISTRY;
export type StackHomeModeLogReason = typeof STACK_LOG_EVENT_REGISTRY.home_mode_switch_failed.reason[number];
export function logHomeModeEvent(event: StackHomeModeLogEvent, reason?: StackHomeModeLogReason): void {
  logger.appendLine(JSON.stringify({ event, ...(reason ? { reason } : {}) }));
}

export function log(message: string, ...args: unknown[]): void {
  logger.appendLine(format(message, ...args));
}

export function sanitizeLogText(value: unknown): string {
  return String(value).replace(/(?:https?|socks5?):\/\/[^\s"'<>]+/gi, '<url>').replace(/po_token=[^\s;&]+/gi, 'po_token=<redacted>').replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1<credentials>@').slice(0, 300);
}
