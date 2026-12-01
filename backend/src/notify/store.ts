// The notification store (NOTIFY-01 step 2): notifiers, the admin inbox, the send log and the
// dedupe state. Records only. A notifier secret goes through lib/secrets as ciphertext and is
// never returned; the public view carries `secret_set`. The log has no body field by design.
// Plan: docs/plans/stack-notifications-2026-12-01.md.
import { and, desc, eq, gte, lt } from "drizzle-orm";
import { StackNotifierConfig } from "@maipai/spec/stack/ts/stack-notifier.js";
import type { StackNotifier } from "@maipai/spec/stack/ts/stack-notifier.js";
import type { StackNotificationInboxItem } from "@maipai/spec/stack/ts/stack-notification-inbox-item.js";
import type { StackNotificationLogEntry } from "@maipai/spec/stack/ts/stack-notification-log-entry.js";
import { db } from "@/db";
import { notifiers, notifyInbox, notifyLog, notifyOpen } from "@/db/schema";
import { decryptSecret, encryptSecret } from "@/lib/secrets";

type NotifierKind = StackNotifier["kind"];
type NotifierRow = typeof notifiers.$inferSelect;
type Level = StackNotificationInboxItem["level"];
type Fix = NonNullable<StackNotificationInboxItem["fix"]>;

/** A refusal with a plain sentence; routes show `message` to the admin as is. */
export class NotifyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
function newId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let suffix = "";
  for (const byte of bytes) suffix += ALPHABET[byte % ALPHABET.length];
  return `${prefix}_${suffix}`;
}
const nowIso = (): string => new Date().toISOString();

// ---- notifiers ----------------------------------------------------------------------------

/** True for 169.254.0.0/16 and fe80::/10 hosts: a notifier may never aim at link-local space. */
function linkLocal(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return /^169\.254\./.test(host) || /^fe[89ab][0-9a-f]:/.test(host) || host === "fe80::";
}

/** Validates a notifier config for its kind; throws a plain sentence on any problem. */
export function checkConfig(kind: NotifierKind, config: unknown): Record<string, unknown> {
  const fail = (message: string): never => { throw new NotifyError("invalid_notifier", message); };
  const obj = { ...((config ?? {}) as Record<string, unknown>) };
  // A form sends every field as text; the port is a number.
  if (kind === "email" && typeof obj.port === "string" && /^\d+$/.test(obj.port.trim())) obj.port = Number(obj.port.trim());
  const need = (key: string, what: string): void => {
    const value = obj[key];
    if (value === undefined || value === null || value === "") fail(`A ${kind} notifier needs ${what}. Fill it in and save again.`);
  };
  if (kind === "telegram") need("chat_id", "a chat id");
  if (kind === "ntfy") { need("server", "a server address"); need("topic", "a topic"); }
  if (kind === "webhook") need("url", "a web address");
  if (kind === "email") { need("host", "a mail server"); need("port", "a port"); need("from", "a from address"); need("to", "a to address"); need("user", "a user name"); }
  const address = kind === "ntfy" ? obj.server : kind === "webhook" ? obj.url : null;
  if (typeof address === "string") {
    let url: URL | null = null;
    try { url = new URL(address); } catch { /* reported below */ }
    if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
      fail(`${address} is not a web address. Use one that starts with http:// or https://.`);
    } else if (linkLocal(url.hostname)) {
      fail("That address is a link-local address (169.254.x.x or fe80::), which a notifier may not send to. Use a normal address.");
    }
  }
  const parsed = StackNotifierConfig.safeParse(obj);
  if (!parsed.success) fail(`The ${kind} settings are not valid (${parsed.error.issues[0]?.path.join(".") || "config"}). Check the fields and save again.`);
  return obj;
}

function view(row: NotifierRow): StackNotifier {
  return {
    id: row.id,
    kind: row.kind as NotifierKind,
    name: row.name,
    enabled: row.enabled === 1,
    state: row.state as StackNotifier["state"],
    short_messages: row.shortMessages === 1,
    route: row.route,
    events: row.eventsJson === null ? null : (JSON.parse(row.eventsJson) as string[]),
    config: JSON.parse(row.configJson) as StackNotifier["config"],
    secret_set: row.secretCipher !== null,
    last_used_at: row.lastUsedAt,
    last_error: row.lastError,
    created_at: row.createdAt,
  };
}

/** The bell notifier ("Admin page") exists from the first read on. */
function ensureBell(): void {
  if (db.select({ id: notifiers.id }).from(notifiers).where(eq(notifiers.kind, "bell")).get() !== undefined) return;
  db.insert(notifiers).values({
    id: newId("ntf"), kind: "bell", name: "Admin page", enabled: 1, state: "active",
    shortMessages: 0, route: null, eventsJson: null, configJson: "{}", secretCipher: null,
    lastUsedAt: null, lastError: null, createdAt: nowIso(),
  }).run();
}

function findRow(id: string): NotifierRow {
  ensureBell();
  const row = db.select().from(notifiers).where(eq(notifiers.id, id)).get();
  if (row === undefined) throw new NotifyError("unknown_notifier", `There is no notifier ${id}. Refresh the page and try again.`);
  return row;
}

export function listNotifiers(): StackNotifier[] {
  ensureBell();
  return db.select().from(notifiers).all().map(view);
}

export function getNotifier(id: string): StackNotifier {
  return view(findRow(id));
}

export interface NotifierInput {
  kind: NotifierKind;
  name: string;
  config: unknown;
  secret?: string | null;
  route?: string | null;
  events?: string[] | null;
  short_messages?: boolean;
}

function checkName(name: string, exceptId: string | null): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > 60) throw new NotifyError("invalid_notifier", "Give the notifier a name of 1 to 60 characters.");
  const clash = db.select({ id: notifiers.id }).from(notifiers).where(eq(notifiers.name, trimmed)).get();
  if (clash !== undefined && clash.id !== exceptId) throw new NotifyError("invalid_notifier", `A notifier named ${trimmed} already exists. Pick another name.`);
  return trimmed;
}

export function createNotifier(input: NotifierInput): StackNotifier {
  ensureBell();
  if (input.kind === "bell") throw new NotifyError("invalid_notifier", "The Admin page notifier is built in. Add a Telegram, ntfy, webhook or email notifier instead.");
  const config = checkConfig(input.kind, input.config);
  const name = checkName(input.name, null);
  const row: NotifierRow = {
    id: newId("ntf"), kind: input.kind, name, enabled: 1, state: "not_tested",
    shortMessages: input.short_messages === false ? 0 : 1, route: input.route ?? null,
    eventsJson: input.events == null ? null : JSON.stringify(input.events),
    configJson: JSON.stringify(config),
    secretCipher: input.secret ? encryptSecret(input.secret) : null,
    lastUsedAt: null, lastError: null, createdAt: nowIso(),
  };
  db.insert(notifiers).values(row).run();
  return view(row);
}

export interface NotifierPatch {
  name?: string;
  enabled?: boolean;
  config?: unknown;
  /** A string sets the secret; null clears it; absent keeps it. */
  secret?: string | null;
  route?: string | null;
  events?: string[] | null;
  short_messages?: boolean;
}

export function updateNotifier(id: string, patch: NotifierPatch): StackNotifier {
  const row = findRow(id);
  const set: Partial<NotifierRow> = {};
  if (row.kind === "bell") {
    if (patch.enabled === false) throw new NotifyError("bell_fixed", "The Admin page notifier is always on and cannot be turned off.");
    if (patch.name !== undefined && patch.name !== row.name) throw new NotifyError("bell_fixed", "The Admin page notifier cannot be renamed.");
    if (patch.config !== undefined || patch.secret != null || patch.route != null) throw new NotifyError("bell_fixed", "The Admin page notifier has no settings to change.");
  }
  if (patch.name !== undefined) set.name = checkName(patch.name, id);
  if (patch.enabled !== undefined) set.enabled = patch.enabled ? 1 : 0;
  if (patch.config !== undefined) set.configJson = JSON.stringify(checkConfig(row.kind as NotifierKind, patch.config));
  if (patch.secret !== undefined) set.secretCipher = patch.secret === null || patch.secret === "" ? null : encryptSecret(patch.secret);
  if (patch.route !== undefined) set.route = patch.route;
  if (patch.events !== undefined) set.eventsJson = patch.events === null ? null : JSON.stringify(patch.events);
  if (patch.short_messages !== undefined) set.shortMessages = patch.short_messages ? 1 : 0;
  if (patch.config !== undefined || patch.secret !== undefined) { set.state = "not_tested"; set.lastError = null; }
  if (Object.keys(set).length > 0) db.update(notifiers).set(set).where(eq(notifiers.id, id)).run();
  return view(findRow(id));
}

export function deleteNotifier(id: string): void {
  const row = findRow(id);
  if (row.kind === "bell") throw new NotifyError("bell_fixed", "The Admin page notifier is built in and cannot be deleted.");
  db.delete(notifiers).where(eq(notifiers.id, id)).run();
}

/** The decrypted secret, for the sender only. Never route this to a response. */
export function getNotifierSecret(id: string): string | null {
  const row = findRow(id);
  return row.secretCipher === null ? null : decryptSecret(row.secretCipher);
}

/** Records the outcome of a send or test: state, last use and last error. */
export function recordNotifierResult(id: string, ok: boolean, error: string | null): void {
  db.update(notifiers).set(ok
    ? { state: "active", lastUsedAt: nowIso(), lastError: null }
    : { state: "failing", lastError: error }).where(eq(notifiers.id, id)).run();
}

// ---- inbox --------------------------------------------------------------------------------

function inboxView(row: typeof notifyInbox.$inferSelect): StackNotificationInboxItem {
  return {
    id: row.id, at: row.at, entry_id: row.entryId, key: row.key, level: row.level as Level,
    title: row.title, text: row.text, fix: row.fixJson === null ? null : (JSON.parse(row.fixJson) as Fix),
    read: row.read === 1, resolved: row.resolved === 1,
  };
}

export function addInbox(item: { entry_id: string; key: string; level: Level; title: string; text: string; fix?: Fix | null }): StackNotificationInboxItem {
  const row = {
    id: newId("nin"), at: nowIso(), entryId: item.entry_id, key: item.key, level: item.level,
    title: item.title, text: item.text, fixJson: item.fix ? JSON.stringify(item.fix) : null, read: 0, resolved: 0,
  };
  db.insert(notifyInbox).values(row).run();
  return inboxView(row);
}

export function listInbox(opts: { unread?: boolean } = {}): StackNotificationInboxItem[] {
  const rows = opts.unread === true
    ? db.select().from(notifyInbox).where(eq(notifyInbox.read, 0)).orderBy(desc(notifyInbox.at)).all()
    : db.select().from(notifyInbox).orderBy(desc(notifyInbox.at)).all();
  return rows.map(inboxView);
}

/** Marks one item, or every item with "all", as read. */
export function markRead(idOrAll: string): number {
  const where = idOrAll === "all" ? eq(notifyInbox.read, 0) : and(eq(notifyInbox.id, idOrAll), eq(notifyInbox.read, 0));
  return db.update(notifyInbox).set({ read: 1 }).where(where).returning({ id: notifyInbox.id }).all().length;
}

/** The condition behind a key cleared itself: its inbox items turn resolved. */
export function resolveInbox(key: string): number {
  return db.update(notifyInbox).set({ resolved: 1 }).where(and(eq(notifyInbox.key, key), eq(notifyInbox.resolved, 0))).returning({ id: notifyInbox.id }).all().length;
}

export function summary(): { unread: number; critical_unread: number } {
  const unread = db.select().from(notifyInbox).where(eq(notifyInbox.read, 0)).all();
  return { unread: unread.length, critical_unread: unread.filter((row) => row.level === "immediate").length };
}

// ---- log ----------------------------------------------------------------------------------

function logView(row: typeof notifyLog.$inferSelect): StackNotificationLogEntry {
  return {
    id: row.id, at: row.at, entry_id: row.entryId, key: row.key, notifier: row.notifier,
    result: row.result as StackNotificationLogEntry["result"], attempts: row.attempts, error_code: row.errorCode,
  };
}

export function addLog(entry: { entry_id: string; key: string; notifier: string; result: StackNotificationLogEntry["result"]; attempts: number; error_code?: string | null }): StackNotificationLogEntry {
  const row = {
    id: newId("nlg"), at: nowIso(), entryId: entry.entry_id, key: entry.key, notifier: entry.notifier,
    result: entry.result, attempts: Math.min(3, Math.max(0, entry.attempts)), errorCode: entry.error_code ?? null,
  };
  db.insert(notifyLog).values(row).run();
  return logView(row);
}

export function listLog(opts: { limit?: number; since?: string } = {}): StackNotificationLogEntry[] {
  const rows = opts.since === undefined
    ? db.select().from(notifyLog).orderBy(desc(notifyLog.at)).all()
    : db.select().from(notifyLog).where(gte(notifyLog.at, opts.since)).orderBy(desc(notifyLog.at)).all();
  return rows.slice(0, opts.limit ?? 100).map(logView);
}

/** Drops inbox and log rows older than `days` (30 by default). Returns how many went. */
export function pruneOlderThan(days = 30, now: Date = new Date()): number {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  return db.delete(notifyInbox).where(lt(notifyInbox.at, cutoff)).returning({ id: notifyInbox.id }).all().length
    + db.delete(notifyLog).where(lt(notifyLog.at, cutoff)).returning({ id: notifyLog.id }).all().length;
}

// ---- dedupe state -------------------------------------------------------------------------

export interface OpenNotice { key: string; entryId: string; openedAt: string; lastSentAt: string | null; flaps: string[]; count: number }

function openView(row: typeof notifyOpen.$inferSelect): OpenNotice {
  return { key: row.key, entryId: row.entryId, openedAt: row.openedAt, lastSentAt: row.lastSentAt, flaps: JSON.parse(row.flapsJson) as string[], count: row.count };
}

export function getOpen(key: string): OpenNotice | null {
  const row = db.select().from(notifyOpen).where(eq(notifyOpen.key, key)).get();
  return row === undefined ? null : openView(row);
}

export function listOpen(): OpenNotice[] {
  return db.select().from(notifyOpen).all().map(openView);
}

/** Opens (or re-opens) a notice key; the count of times it opened goes up by one. */
export function openNotice(key: string, entryId: string, at: string = nowIso()): OpenNotice {
  const existing = getOpen(key);
  if (existing === null) {
    db.insert(notifyOpen).values({ key, entryId, openedAt: at, lastSentAt: null, flapsJson: "[]", count: 1 }).run();
  } else {
    db.update(notifyOpen).set({ count: existing.count + 1 }).where(eq(notifyOpen.key, key)).run();
  }
  return getOpen(key)!;
}

export function markSent(key: string, at: string = nowIso()): void {
  db.update(notifyOpen).set({ lastSentAt: at }).where(eq(notifyOpen.key, key)).run();
}

export function setFlaps(key: string, flaps: string[]): void {
  db.update(notifyOpen).set({ flapsJson: JSON.stringify(flaps) }).where(eq(notifyOpen.key, key)).run();
}

export function closeNotice(key: string): void {
  db.delete(notifyOpen).where(eq(notifyOpen.key, key)).run();
}
