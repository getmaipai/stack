// The notification engine (NOTIFY-01 step 3): turns health transitions and feed events into messages for the
// Stack's own admin. Rules, in order (plan "Delivery"): match, dedupe, flap guard, hold, fan out, retry, cap,
// close, log. Everything outside this file is injected (clock, senders, settings, health), so tests run with a
// fake clock and fake senders and never sleep. Time moves only through `tick()`, which the real start calls on an
// interval. The admin page inbox (the bell) is written at once; quiet hours and the digest hold pings only.
import { createHash } from "node:crypto";
import type { StackNotificationCatalogEntry } from "@maipai/spec/stack/ts/stack-notification-catalog-entry.js";
import type { StackNotifier } from "@maipai/spec/stack/ts/stack-notifier.js";
import { subscribe } from "@/lib/events";
import { onHealEvent, type HealEvent } from "@/lib/selfHeal";
import { raise as raiseHealth, resolve as resolveHealth, type HealthSeverity } from "@/lib/health";
import { settingValues, type SettingValue } from "@/settings";
import { entryForEvent, eventSettingKey, matchHealthCode } from "./catalog";
import * as store from "./store";

type Entry = StackNotificationCatalogEntry;
type Level = Entry["level"];
type Fix = NonNullable<Parameters<typeof store.addInbox>[0]["fix"]>;

export interface Message { title: string; text: string; kind: "open" | "resolved" | "flap" | "digest" | "more"; /** Stable across retries of one message; senders that need an id use it. */ id?: string }
export type SendResult = { ok: true } | { ok: false; code: string; why: string };
export interface Sender { kind: StackNotifier["kind"]; send(notifier: StackNotifier, message: Message): Promise<SendResult> }

export interface NotifyDeps {
  now(): number;
  senders: Sender[];
  /** A setting value, or undefined when the key is not declared. */
  setting(key: string): SettingValue | undefined;
  stackName(): string;
  raiseNotifierFailing(name: string): void;
  resolveNotifierFailing(name: string): void;
}

export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];
const FLAP_WINDOW_MS = 3_600_000;
const FLAP_LIMIT = 3;
const CAP_PER_HOUR = 20;
const FAIL_STREAK = 3;
const REPEAT_MS = { daily: 86_400_000, "6h": 21_600_000 } as const;

interface Live { entry: Entry; key: string; title: string; text: string; fix: Fix | null; level: Level }
interface Job { notifier: StackNotifier; live: Live; message: Message; attempt: number; due: number }

let deps: NotifyDeps | null = null;
let unsubscribers: Array<() => void> = [];
let timer: ReturnType<typeof setInterval> | null = null;
const live = new Map<string, Live>();
const flaps = new Map<string, { times: number[]; told: boolean }>();
let held: Array<{ notifier: StackNotifier; live: Live; message: Message }> = [];
let digest: Array<{ notifier: StackNotifier; title: string }> = [];
let digestDay = "";
let lastPrune = 0;
let retries: Job[] = [];
const sentTimes = new Map<string, number[]>();
const overflow = new Map<string, number>();
const streak = new Map<string, number>();
const inFlight = new Set<Promise<void>>();

// ---- helpers --------------------------------------------------------------------------------

function realDeps(): NotifyDeps {
  return {
    now: () => Date.now(),
    senders: [],
    setting: (key) => settingValues()[key],
    stackName: () => process.env.STACK_NAME ?? "Stack",
    raiseNotifierFailing: (name) => { raiseHealth({ code: `notify.notifier-failing.${name}`, severity: "warning", title: `Notifier ${name} is failing`, text: `Notifier ${name} failed three sends in a row.`, cause: "The service refused or did not answer.", fix: { label: "Open Notifications", action: "open_screen", screen: "notifications" } }); },
    resolveNotifierFailing: (name) => { resolveHealth(`notify.notifier-failing.${name}`); },
  };
}

function d(): NotifyDeps {
  if (deps === null) throw new Error("The notification engine is not started.");
  return deps;
}

function eventOn(entry: Entry): boolean {
  const value = d().setting(eventSettingKey(entry.id));
  return typeof value === "boolean" ? value : entry.default_on;
}

function parseClock(value: SettingValue | undefined): number | null {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (match === null) return null;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return minutes < 24 * 60 ? minutes : null;
}
const minuteOfDay = (ms: number): number => { const date = new Date(ms); return date.getHours() * 60 + date.getMinutes(); };

function inQuiet(ms: number): boolean {
  const from = parseClock(d().setting("stack.notify.quiet_from"));
  const to = parseClock(d().setting("stack.notify.quiet_to"));
  if (from === null || to === null || from === to) return false;
  const now = minuteOfDay(ms);
  return from < to ? now >= from && now < to : now >= from || now < to;
}

function fill(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_all, key: string) => {
    const value = data[key];
    return typeof value === "string" && value !== "" ? value : "this";
  });
}

function wrap(notifier: StackNotifier, text: string): string {
  return notifier.short_messages ? text : `[${d().stackName()}] ${text}`;
}

function firstSentence(text: string): string {
  return (text.split(". ")[0] ?? text).replace(/\.$/, "");
}

function targets(entry: Entry): StackNotifier[] {
  return store.listNotifiers().filter((notifier) => notifier.kind !== "bell" && notifier.enabled
    && (notifier.events === null || notifier.events.includes(entry.id)));
}

// ---- sending --------------------------------------------------------------------------------

function senderFor(kind: StackNotifier["kind"]): Sender | undefined {
  return d().senders.find((sender) => sender.kind === kind);
}

/** One message to one notifier, honouring the hourly cap. Failures queue a retry. */
async function sendNow(notifier: StackNotifier, lv: Live, message: Message, attempt: number): Promise<void> {
  const now = d().now();
  if (message.id === undefined) message = { ...message, id: `msg_${now.toString(36)}${createHash("sha1").update(lv.key).digest("hex").slice(0, 6)}` };
  if (attempt === 0) {
    const times = (sentTimes.get(notifier.id) ?? []).filter((at) => now - at < FLAP_WINDOW_MS);
    sentTimes.set(notifier.id, times);
    if (times.length >= CAP_PER_HOUR && message.kind !== "more") {
      overflow.set(notifier.id, (overflow.get(notifier.id) ?? 0) + 1);
      store.addLog({ entry_id: lv.entry.id, key: lv.key, notifier: notifier.name, result: "held", attempts: 0 });
      return;
    }
    times.push(now);
  }
  const sender = senderFor(notifier.kind);
  const result: SendResult = sender === undefined
    ? { ok: false, code: "no_sender", why: `No sender for ${notifier.kind}.` }
    : await sender.send(notifier, { ...message, text: wrap(notifier, message.text) }).catch((error: unknown): SendResult => ({ ok: false, code: "send_threw", why: String((error as Error)?.message ?? error).slice(0, 120) }));
  if (result.ok) {
    store.addLog({ entry_id: lv.entry.id, key: lv.key, notifier: notifier.name, result: "sent", attempts: attempt + 1 });
    store.recordNotifierResult(notifier.id, true, null);
    if (streak.get(notifier.id)) { streak.set(notifier.id, 0); d().resolveNotifierFailing(notifier.name); }
    return;
  }
  if (attempt < RETRY_DELAYS_MS.length) {
    retries.push({ notifier, live: lv, message, attempt: attempt + 1, due: d().now() + (RETRY_DELAYS_MS[attempt] ?? 0) });
    return;
  }
  store.addLog({ entry_id: lv.entry.id, key: lv.key, notifier: notifier.name, result: "failed", attempts: attempt + 1, error_code: result.code });
  store.recordNotifierResult(notifier.id, false, result.why);
  const failed = (streak.get(notifier.id) ?? 0) + 1;
  streak.set(notifier.id, failed);
  if (failed === FAIL_STREAK) d().raiseNotifierFailing(notifier.name);
}

function track(promise: Promise<void>): void {
  inFlight.add(promise);
  void promise.finally(() => inFlight.delete(promise));
}

/** Resolves when every send started so far has finished (tests). */
export async function settled(): Promise<void> {
  while (inFlight.size > 0) await Promise.all([...inFlight]);
}

function deliver(lv: Live, message: Message): void {
  const now = d().now();
  const level = lv.level;
  for (const notifier of targets(lv.entry)) {
    if (lv.entry.id === "notify.notifier-failing" && notifier.state === "failing") continue;
    if (message.kind === "open" && level === "passive") { digest.push({ notifier, title: message.title }); continue; }
    if (level !== "immediate" && inQuiet(now)) { held.push({ notifier, live: lv, message }); continue; }
    track(sendNow(notifier, lv, message, 0));
  }
}

// ---- opening and closing ------------------------------------------------------------------

function open(entry: Entry, key: string, data: Record<string, unknown>, opts: { title?: string; oneShot?: boolean } = {}): void {
  if (!eventOn(entry)) return;
  const now = d().now();
  const existing = store.getOpen(key);
  if (existing !== null) { store.openNotice(key, entry.id); return; }
  const text = fill(entry.template, data);
  const title = opts.title ?? firstSentence(text);
  const lv: Live = { entry, key, title, text, fix: entry.actions[0] ?? null, level: entry.level };
  const history = flaps.get(key) ?? { times: [], told: false };
  history.times = history.times.filter((at) => now - at < FLAP_WINDOW_MS);
  if (history.times.length === 0) history.told = false;
  flaps.set(key, history);
  if (history.times.length >= FLAP_LIMIT) {
    if (!history.told) {
      history.told = true;
      deliver(lv, { title, text: `${title} keeps happening. More messages about it are paused for up to an hour.`, kind: "flap" });
    }
    return;
  }
  history.times.push(now);
  store.openNotice(key, entry.id, new Date(now).toISOString());
  store.markSent(key, new Date(now).toISOString());
  live.set(key, lv);
  store.addInbox({ entry_id: entry.id, key, level: entry.level, title, text, fix: lv.fix });
  deliver(lv, { title, text, kind: "open" });
  if (opts.oneShot === true) { store.closeNotice(key); live.delete(key); }
}

function close(key: string): void {
  const was = store.getOpen(key);
  if (was === null) return;
  const lv = live.get(key);
  store.closeNotice(key);
  live.delete(key);
  store.resolveInbox(key);
  const entry = lv?.entry ?? matchHealthCode(key) ?? entryForEvent(key.split(":")[0] ?? "");
  if (entry === null || entry === undefined || !entry.resolves || was.lastSentAt === null) return;
  const text = `Back to normal: ${lv?.title ?? firstSentence(fill(entry.template, {}))}.`;
  deliver(lv ?? { entry, key, title: text, text, fix: null, level: entry.level }, { title: `Back to normal`, text, kind: "resolved" });
}

// ---- inputs -------------------------------------------------------------------------------

export function handleHealth(change: { code: string; severity: HealthSeverity; title: string; open: boolean }): void {
  const entry = matchHealthCode(change.code, change.severity);
  if (entry === null) return;
  if (!change.open) { close(change.code); return; }
  const subject = change.code.startsWith(entry.source.match) ? change.code.slice(entry.source.match.length) : change.code;
  open(entry, change.code, { role: subject, name: subject }, { title: change.title });
}

export function handleEvent(id: string, data: Record<string, unknown>): void {
  const entry = entryForEvent(id);
  if (entry === null) return;
  const subject = String(data.host ?? data.name ?? data.role ?? "-");
  const key = `${id}:${subject}`;
  if (id === "browser.needs_person") {
    if (data.needed === false) close(key); else open(entry, key, { host: data.host });
    return;
  }
  open(entry, key, { role: data.role, host: data.host, name: data.name }, { oneShot: true });
}

export function handleHeal(event: HealEvent): void {
  if (event.kind === "healed") handleEvent("engine.healed", { role: event.role });
}

// ---- time ---------------------------------------------------------------------------------

/** Moves the engine's clock work forward: retries, held messages, the digest, the cap overflow and repeats. */
export function tick(): void {
  const now = d().now();
  const due = retries.filter((job) => job.due <= now);
  retries = retries.filter((job) => job.due > now);
  for (const job of due) {
    const current = store.listNotifiers().find((candidate) => candidate.id === job.notifier.id);
    if (current !== undefined && current.enabled) track(sendNow(current, job.live, job.message, job.attempt));
  }

  if (!inQuiet(now) && held.length > 0) {
    const release = held;
    held = [];
    for (const item of release) track(sendNow(item.notifier, item.live, item.message, 0));
  }

  const when = parseClock(d().setting("stack.notify.digest_time") ?? "09:00") ?? 9 * 60;
  const day = new Date(now).toDateString();
  if (digest.length > 0 && digestDay !== day && minuteOfDay(now) >= when && !inQuiet(now)) {
    digestDay = day;
    const batch = digest;
    digest = [];
    const byNotifier = new Map<string, { notifier: StackNotifier; titles: string[] }>();
    for (const item of batch) {
      const group = byNotifier.get(item.notifier.id) ?? { notifier: item.notifier, titles: [] };
      group.titles.push(item.title);
      byNotifier.set(item.notifier.id, group);
    }
    const entry = entryForEvent("engine.healed") ?? batch[0] as never;
    for (const { notifier, titles } of byNotifier.values()) {
      const text = `Today: ${[...new Set(titles)].join("; ")}.`;
      track(sendNow(notifier, { entry, key: "digest", title: "Daily summary", text, fix: null, level: "passive" }, { title: "Daily summary", text, kind: "digest" }, 0));
    }
  }

  for (const [id, count] of [...overflow]) {
    const times = (sentTimes.get(id) ?? []).filter((at) => now - at < FLAP_WINDOW_MS);
    sentTimes.set(id, times);
    const notifier = store.listNotifiers().find((candidate) => candidate.id === id);
    if (count > 0 && times.length < CAP_PER_HOUR && notifier !== undefined) {
      overflow.delete(id);
      const entry = entryForEvent("engine.healed") ?? matchHealthCode("health.other", "error");
      if (entry === null) continue;
      const text = `${count} more ${count === 1 ? "message was" : "messages were"} held back. Open the admin page to read ${count === 1 ? "it" : "them"}.`;
      track(sendNow(notifier, { entry, key: "more", title: "More messages", text, fix: null, level: "passive" }, { title: "More messages", text, kind: "more" }, 0));
    }
  }

  if (now - lastPrune >= 86_400_000) { lastPrune = now; try { store.pruneOlderThan(30, new Date(now)); } catch { /* pruning is housekeeping */ } }

  const repeatCritical = d().setting("stack.notify.repeat_critical") === true;
  for (const lv of live.values()) {
    const row = store.getOpen(lv.key);
    if (row === null || row.lastSentAt === null) continue;
    const every = lv.entry.repeat !== "never" ? REPEAT_MS[lv.entry.repeat] : repeatCritical && lv.level === "immediate" ? REPEAT_MS["6h"] : null;
    if (every === null || now - Date.parse(row.lastSentAt) < every) continue;
    store.markSent(lv.key, new Date(now).toISOString());
    store.addInbox({ entry_id: lv.entry.id, key: lv.key, level: lv.level, title: lv.title, text: lv.text, fix: lv.fix });
    deliver(lv, { title: lv.title, text: lv.text, kind: "open" });
  }
}

// ---- lifecycle ----------------------------------------------------------------------------

export function startNotify(given: Partial<NotifyDeps> = {}): void {
  stopNotify();
  deps = { ...realDeps(), ...given };
  unsubscribers = [
    subscribe((event) => {
      const data = event.data as Record<string, unknown>;
      if (event.id === "health.changed") {
        handleHealth({ code: String(data.code), severity: data.severity as HealthSeverity, title: String(data.title ?? data.code), open: data.open === true });
      } else handleEvent(event.id, data);
    }),
    onHealEvent(handleHeal),
  ];
  if (given.now === undefined) {
    timer = setInterval(tick, 15_000);
    (timer as unknown as { unref?: () => void }).unref?.();
  }
}

export function stopNotify(): void {
  for (const off of unsubscribers) off();
  unsubscribers = [];
  if (timer !== null) { clearInterval(timer); timer = null; }
  deps = null;
}

export function __resetNotifyForTests(): void {
  stopNotify();
  live.clear(); flaps.clear(); held = []; digest = []; digestDay = ""; lastPrune = 0; retries = [];
  sentTimes.clear(); overflow.clear(); streak.clear(); inFlight.clear();
}
