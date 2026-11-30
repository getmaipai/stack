// NEEDS-ATTENTION-01: the one place a condition becomes a Health item. A source (a provider) says what is wrong right now as plain
// data; this registry raises it into the Health list, resolves it when it stops being true, honours a snooze and keeps the counts
// every surface shows. Adding a source is one `registerAttentionProvider({...})` call: no screen, route or event changes.
//
// Severity: `critical`, `error` and `warning` need a person (headline "Something needs attention", red pill); `info` is good to
// know (a quiet badge, never counted as a problem). Each item carries at most one fix: a Stack action, or `open_screen` naming the
// screen that holds the real fix (stack/screens.json).
import { eq, like } from "drizzle-orm";
import { db } from "@/db";
import { meta } from "@/db/schema";
import { list as listHealth, raise, resolve, type HealthFix, type HealthItem, type HealthSeverity } from "@/lib/health";
import type { HardwareInfo } from "@/lib/hardware";

export interface AttentionProblem {
  /** Stable code, starts with the provider's prefix. */
  code: string;
  severity: HealthSeverity;
  title: string;
  /** What is true, in plain words. */
  text: string;
  cause: string;
  fix?: HealthFix;
  /** True when "Remind me later" may hide this item for a day. Never for anything dangerous. */
  snoozable?: boolean;
}

export interface AttentionContext { now: Date; hardware: () => Promise<HardwareInfo> }

export interface AttentionProvider {
  id: string;
  /** Every code this provider raises starts with this; the registry resolves open items under it that the provider no longer reports. */
  prefix: string;
  /** How long a result is reused before the source is read again (expensive sources). 0 reads on every sweep. */
  intervalMs?: number;
  collect: (ctx: AttentionContext) => AttentionProblem[] | Promise<AttentionProblem[]>;
}

export const SNOOZE_MS = 24 * 60 * 60 * 1000;
const SNOOZE_KEY = "attention.snooze.";

const registered: AttentionProvider[] = [];
let override: AttentionProvider[] | null = null;
const cache = new Map<string, { at: number; items: AttentionProblem[] }>();
const snoozableNow = new Map<string, boolean>();
let inflight: Promise<void> | null = null;

export function registerAttentionProvider(provider: AttentionProvider): void {
  if (!registered.some((entry) => entry.id === provider.id)) registered.push(provider);
}
/** Tests: run only these providers (null: the registered ones). */
export function __setAttentionProvidersForTests(providers: AttentionProvider[] | null): void { override = providers; cache.clear(); snoozableNow.clear(); }
export const attentionProviders = (): AttentionProvider[] => override ?? registered;

function snoozedUntil(code: string): number {
  const value = db.select({ value: meta.value }).from(meta).where(eq(meta.key, SNOOZE_KEY + code)).get()?.value;
  const at = value ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? at : 0;
}
function writeSnooze(code: string, until: Date): void {
  db.insert(meta).values({ key: SNOOZE_KEY + code, value: until.toISOString() }).onConflictDoUpdate({ target: meta.key, set: { value: until.toISOString() } }).run();
}

async function runSweep(options: { now?: Date; hardware?: () => Promise<HardwareInfo>; force?: boolean }): Promise<void> {
  const now = options.now ?? new Date();
  const ctx: AttentionContext = { now, hardware: options.hardware ?? (async () => (await import("@/lib/hardware")).detectHardware()) };
  for (const provider of attentionProviders()) {
    const entry = cache.get(provider.id);
    let items = entry?.items ?? null;
    if (options.force || !entry || now.getTime() - entry.at >= (provider.intervalMs ?? 0) || now.getTime() < entry.at) {
      try {
        items = await provider.collect(ctx);
        cache.set(provider.id, { at: now.getTime(), items });
      } catch {
        // A source that cannot be read leaves what it last said; it never invents a problem or a recovery.
        if (!entry) continue;
      }
    }
    const present = new Set<string>();
    for (const item of items ?? []) {
      if (!item.code.startsWith(provider.prefix)) continue;
      snoozableNow.set(item.code, item.snoozable === true);
      if (item.snoozable && snoozedUntil(item.code) > now.getTime()) continue;
      raise({ code: item.code, severity: item.severity, title: item.title, text: item.text, cause: item.cause, ...(item.fix ? { fix: item.fix } : {}) }, now);
      present.add(item.code);
    }
    for (const open of listHealth()) if (open.code.startsWith(provider.prefix) && !present.has(open.code)) resolve(open.code, now);
  }
}

/** Read every source and bring the Health list in line. One sweep at a time; a second caller waits for the one running. */
export function sweepAttention(options: { now?: Date; hardware?: () => Promise<HardwareInfo>; force?: boolean } = {}): Promise<void> {
  if (inflight) return inflight;
  inflight = runSweep(options).finally(() => { inflight = null; });
  return inflight;
}

/** The Health list with the snooze flag filled in. */
export function withSnooze(items: HealthItem[]): Array<HealthItem & { snoozable?: true }> {
  return items.map((item) => (snoozableNow.get(item.code) ? { ...item, snoozable: true as const } : item));
}

/** Hide an item for a day. Only items a source marked snoozable; false when it is unknown, not open or not snoozable. */
export function snoozeAttention(code: string, now = new Date()): boolean {
  if (!snoozableNow.get(code) || !listHealth().some((item) => item.code === code)) return false;
  writeSnooze(code, new Date(now.getTime() + SNOOZE_MS));
  return resolve(code, now);
}

export function __resetAttentionForTests(): void { cache.clear(); snoozableNow.clear(); inflight = null; db.delete(meta).where(like(meta.key, `${SNOOZE_KEY}%`)).run(); }

/** Sweep on a timer so Home gets its event even when nobody has the page open. */
export function startAttention(): () => void {
  const timer = setInterval(() => { void sweepAttention(); }, 60_000);
  (timer as unknown as { unref?: () => void }).unref?.();
  void sweepAttention();
  return () => clearInterval(timer);
}
