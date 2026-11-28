// The egress store: proxy routes and the rules that point work at them (EGRESS-01).
// Records only; the door that sends traffic is a later slice. No secret value is stored in
// the clear: the proxy login and the status key go through lib/secrets as ciphertext, and the
// public view carries `has_login` / `has_status_key` instead.
// Plan: docs/plans/egress-routes-2026-11-28.md ("Model", "Storage, migration and backup").
import { eq, or } from "drizzle-orm";
import { createHlcClock } from "@maipai/core/src/hlc";
import { db } from "@/db";
import { egressRoutes, egressRules } from "@/db/schema";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import {
  DIRECT,
  egressError,
  isPurpose,
  normalizeHost,
  routeUrlProblem,
  validHostPattern,
  validRouteName,
  type EgressRoute,
  type EgressRule,
} from "./types";

type RouteRow = typeof egressRoutes.$inferSelect;

/** The public shape of one route: the spec's fields plus the honest state. Never a secret. */
export interface EgressRouteView extends EgressRoute {
  status_url: string | null;
  has_status_key: boolean;
  state: string;
  state_since: string | null;
  created_at: string;
  provenance: string;
  hlc: string;
}

const clock = createHlcClock("stackegress");
let seeded = false;
function nextHlc(): string {
  if (!seeded) {
    seeded = true;
    for (const row of db.select({ hlc: egressRoutes.hlc }).from(egressRoutes).all()) clock.seed(row.hlc);
    for (const row of db.select({ hlc: egressRules.hlc }).from(egressRules).all()) clock.seed(row.hlc);
  }
  return clock.next();
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
/** `route_` plus 8 lowercase letters or digits. Rules point at the id, so a rename breaks nothing. */
function newRouteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let suffix = "";
  for (const byte of bytes) suffix += ID_ALPHABET[byte % ID_ALPHABET.length];
  return `route_${suffix}`;
}

const nowIso = (): string => new Date().toISOString();

function view(row: RouteRow): EgressRouteView {
  return {
    id: row.id,
    name: row.name,
    kind: "http",
    url: row.url,
    has_login: row.loginCipher !== null,
    exit_hint: row.exitHint,
    paused: row.paused === 1,
    status_url: row.statusUrl,
    has_status_key: row.statusKeyCipher !== null,
    state: row.state,
    state_since: row.stateSince,
    created_at: row.createdAt,
    provenance: row.provenance,
    hlc: row.hlc,
  };
}

/** A stored route by id or by name, or an unknown_route refusal. */
function findRow(idOrName: string): RouteRow {
  const row = db.select().from(egressRoutes)
    .where(or(eq(egressRoutes.id, idOrName), eq(egressRoutes.name, idOrName))).get();
  if (row === undefined) throw egressError("unknown_route", { name: idOrName });
  return row;
}

/** A proxy login, kept as `{"u":...,"p":...}` inside one ciphertext. */
function cipherForLogin(login: { username: string; password: string }): string {
  return encryptSecret(JSON.stringify({ u: login.username, p: login.password }));
}

function checkName(name: string): string {
  const trimmed = name.trim();
  if (!validRouteName(trimmed)) {
    throw egressError("invalid_route", {
      message: `A route name is lowercase letters, digits and dashes, up to 31 characters, and not "${DIRECT}". Fix ${name}.`,
    });
  }
  return trimmed;
}

function checkUrl(url: string): string {
  const problem = routeUrlProblem(url);
  if (problem !== null) throw egressError(problem.code, { message: problem.message });
  return url.trim();
}

function checkLogin(login: { username: string; password: string }): { username: string; password: string } {
  if (login.username.trim() === "" || login.password === "") {
    throw egressError("invalid_route", { message: "Give the proxy login a user name and a password, or leave it out." });
  }
  return { username: login.username.trim(), password: login.password };
}

function nameIsFree(name: string, exceptId: string | null = null): void {
  const clash = db.select({ id: egressRoutes.id }).from(egressRoutes)
    .where(eq(egressRoutes.name, name)).get();
  if (clash !== undefined && clash.id !== exceptId) {
    throw egressError("invalid_route", { message: `A route named ${name} already exists. Pick another name.` });
  }
}

export interface CreateRouteInput {
  name: string;
  url: string;
  exit_hint?: string;
  login?: { username: string; password: string } | null;
  status_url?: string | null;
  status_key?: string | null;
  provenance?: string;
}

/** Add a route. The login and the status key are stored as ciphertext and never returned. */
export function createRoute(input: CreateRouteInput): EgressRouteView {
  const name = checkName(input.name);
  const url = checkUrl(input.url);
  nameIsFree(name);
  const login = input.login ? checkLogin(input.login) : null;
  const createdAt = nowIso();
  const id = newRouteId();
  db.insert(egressRoutes).values({
    id,
    name,
    kind: "http",
    url,
    loginCipher: login === null ? null : cipherForLogin(login),
    exitHint: input.exit_hint ?? "",
    statusUrl: input.status_url ?? null,
    statusKeyCipher: input.status_key ? encryptSecret(input.status_key) : null,
    paused: 0,
    state: "unknown",
    stateSince: null,
    createdAt,
    provenance: input.provenance ?? "stack:admin",
    hlc: nextHlc(),
  }).run();
  return view(findRow(id));
}

export function listRoutes(): EgressRouteView[] {
  return db.select().from(egressRoutes).all()
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.name.localeCompare(right.name))
    .map(view);
}

/** One route's public view, by id or by name. */
export function getRoute(idOrName: string): EgressRouteView {
  return view(findRow(idOrName));
}

export interface UpdateRoutePatch {
  name?: string;
  url?: string;
  exit_hint?: string;
  /** An object sets the login, null clears it, undefined leaves it alone. */
  login?: { username: string; password: string } | null;
  status_url?: string | null;
  status_key?: string | null;
  paused?: boolean;
}

/** Change a route by id or by name. Renaming keeps every rule working: rules point at the id. */
export function updateRoute(idOrName: string, patch: UpdateRoutePatch): EgressRouteView {
  const row = findRow(idOrName);
  const set: Partial<RouteRow> = { hlc: nextHlc() };
  if (patch.name !== undefined) {
    const name = checkName(patch.name);
    if (name !== row.name) nameIsFree(name, row.id);
    set.name = name;
  }
  if (patch.url !== undefined) set.url = checkUrl(patch.url);
  if (patch.exit_hint !== undefined) set.exitHint = patch.exit_hint;
  if (patch.login !== undefined) {
    set.loginCipher = patch.login === null ? null : cipherForLogin(checkLogin(patch.login));
  }
  if (patch.status_url !== undefined) set.statusUrl = patch.status_url;
  if (patch.status_key !== undefined) set.statusKeyCipher = patch.status_key === null ? null : encryptSecret(patch.status_key);
  if (patch.paused !== undefined) set.paused = patch.paused ? 1 : 0;
  db.update(egressRoutes).set(set).where(eq(egressRoutes.id, row.id)).run();
  return view(findRow(row.id));
}

/** How many rules point at this route, by id or by name. */
function rulesUsing(row: RouteRow): number {
  return db.select({ key: egressRules.key, route: egressRules.route }).from(egressRules).all()
    .filter((rule) => rule.route === row.id || rule.route === row.name).length;
}

/** Remove a route. A rule that names it blocks the deletion. */
export function deleteRoute(idOrName: string): void {
  const row = findRow(idOrName);
  const count = rulesUsing(row);
  if (count > 0) throw egressError("route_in_use", { name: row.name, count });
  db.delete(egressRoutes).where(eq(egressRoutes.id, row.id)).run();
}

export function pauseRoute(idOrName: string): EgressRouteView {
  const row = findRow(idOrName);
  db.update(egressRoutes).set({ paused: 1, hlc: nextHlc() }).where(eq(egressRoutes.id, row.id)).run();
  return view(findRow(row.id));
}

export function resumeRoute(idOrName: string): EgressRouteView {
  const row = findRow(idOrName);
  db.update(egressRoutes).set({ paused: 0, hlc: nextHlc() }).where(eq(egressRoutes.id, row.id)).run();
  return view(findRow(row.id));
}

/**
 * The route's proxy login in the clear, for the door to put on the CONNECT handshake.
 * Only the door uses this: no route handler ever calls it, so a plain value cannot leak into a reply.
 */
export function internalLogin(routeId: string): { username: string; password: string } | null {
  const row = findRow(routeId);
  if (row.loginCipher === null) return null;
  const plain = JSON.parse(decryptSecret(row.loginCipher)) as { u?: string; p?: string };
  return { username: plain.u ?? "", password: plain.p ?? "" };
}

/** The stored host pattern in its normalised form (lowercase punycode, one trailing dot off). */
function normalizePattern(pattern: string): string {
  try {
    return pattern.startsWith("*.") ? `*.${normalizeHost(pattern.slice(2))}` : normalizeHost(pattern);
  } catch {
    throw egressError("invalid_route", {
      message: `That is not a usable host pattern: ${pattern}. Use an exact host like example.com, or *.example.com for a site and its subdomains.`,
    });
  }
}

function ruleKey(match: EgressRule["match"]): string {
  if (match.kind === "default") return "default";
  return match.kind === "purpose" ? `purpose:${match.purpose}` : `host:${normalizePattern(match.pattern)}`;
}

/** A rule's route field (a route id, a route name, or "direct") as the id to store. */
function routeRef(ref: string): string {
  if (ref === DIRECT) return DIRECT;
  const row = db.select({ id: egressRoutes.id }).from(egressRoutes)
    .where(or(eq(egressRoutes.id, ref), eq(egressRoutes.name, ref))).get();
  if (row === undefined) throw egressError("unknown_route", { name: ref });
  return row.id;
}

function ruleView(kind: string, value: string, route: string, strict: number): EgressRule {
  const match: EgressRule["match"] = kind === "default"
    ? { kind: "default" }
    : kind === "purpose" ? { kind: "purpose", purpose: value } : { kind: "host", pattern: value };
  return { match, route, strict: strict === 1 };
}

/** Every rule, default first, then hosts, then purposes. */
export function listRules(): EgressRule[] {
  return db.select().from(egressRules).all()
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((row) => ruleView(row.matchKind, row.matchValue, row.route, row.strict));
}

/** Make the `default` rule point at direct, once. Idempotent, so every read can call it. */
export function ensureDefaultRule(): void {
  if (db.select({ key: egressRules.key }).from(egressRules).where(eq(egressRules.key, "default")).get() !== undefined) return;
  db.insert(egressRules).values({
    key: "default", matchKind: "default", matchValue: "", route: DIRECT, strict: 0,
    updatedAt: nowIso(), hlc: nextHlc(),
  }).run();
}

/** Write one rule; a second write for the same match replaces the first. */
export function putRule(rule: EgressRule): EgressRule {
  const match = rule.match;
  if (match.kind === "purpose" && !isPurpose(match.purpose)) {
    throw egressError("invalid_route", { message: `No purpose is named ${match.purpose}. Read the list at /stack/v1/egress/purposes.` });
  }
  const key = ruleKey(match);
  const matchValue = match.kind === "default" ? "" : match.kind === "purpose" ? match.purpose : normalizePattern(match.pattern);
  if (match.kind === "host" && !validHostPattern(matchValue)) {
    throw egressError("invalid_route", { message: `That is not a usable host pattern: ${match.pattern}. Use an exact host like example.com, or *.example.com for a site and its subdomains.` });
  }
  const route = routeRef(rule.route);
  db.insert(egressRules).values({
    key, matchKind: match.kind, matchValue, route, strict: rule.strict ? 1 : 0,
    updatedAt: nowIso(), hlc: nextHlc(),
  }).onConflictDoUpdate({ target: egressRules.key, set: { matchKind: match.kind, matchValue, route, strict: rule.strict ? 1 : 0, updatedAt: nowIso(), hlc: nextHlc() } }).run();
  return { match: match.kind === "host" ? { kind: "host", pattern: matchValue } : match, route, strict: rule.strict };
}

/** Remove one rule by its match (`default`, `purpose:<id>` or `host:<pattern>`). */
export function deleteRule(match: string): void {
  const key = match.startsWith("host:") ? ruleKey({ kind: "host", pattern: match.slice(5) }) : match.trim();
  if (key === "default") {
    throw egressError("invalid_route", { message: "The default rule cannot be deleted. Change its route instead." });
  }
  db.delete(egressRules).where(eq(egressRules.key, key)).run();
}

/** Everything resolveEgress needs, with the default rule guaranteed to exist. */
export function loadForResolve(): { routes: EgressRoute[]; rules: EgressRule[] } {
  ensureDefaultRule();
  return { routes: listRoutes(), rules: listRules() };
}

/** The honest state a route can hold. `paused` lives on the record itself. */
export const EGRESS_ROUTE_STATES = ["unknown", "up", "down", "needs_login"] as const;
export type EgressRouteState = (typeof EGRESS_ROUTE_STATES)[number];

/**
 * Record what the door or a route test just saw. `state_since` moves only when the
 * state actually changes, so "since when" stays honest. Plan: "Honest state".
 */
export function setRouteState(idOrName: string, state: EgressRouteState): EgressRouteView {
  const row = findRow(idOrName);
  if (row.state === state) return view(row);
  db.update(egressRoutes).set({ state, stateSince: nowIso(), hlc: nextHlc() }).where(eq(egressRoutes.id, row.id)).run();
  return view(findRow(row.id));
}

// Honest-state counters: in memory only, per route id, because the plan counts recent
// behaviour, not history. Three proxy failures in a row turn a route down; getting out
// of down takes two successes in a row, so a flapping route does not flicker.
const proxyFailures = new Map<string, number>();
const proxySuccesses = new Map<string, number>();

/** One failed attempt to reach the proxy itself (not the destination's own failure). */
export function noteProxyFailure(idOrName: string): void {
  const row = findRow(idOrName);
  proxySuccesses.delete(row.id);
  const count = (proxyFailures.get(row.id) ?? 0) + 1;
  proxyFailures.set(row.id, count);
  if (count >= 3) setRouteState(row.id, "down");
}

/** One successful trip to the proxy and back. */
export function noteProxySuccess(idOrName: string): void {
  const row = findRow(idOrName);
  proxyFailures.delete(row.id);
  const count = (proxySuccesses.get(row.id) ?? 0) + 1;
  proxySuccesses.set(row.id, count);
  if (row.state === "down") {
    if (count >= 2) setRouteState(row.id, "up");
  } else {
    setRouteState(row.id, "up");
  }
}

/** Empties both egress tables and forgets the clock's seed, for a clean test run. */
export function __resetEgressForTests(): void {
  db.delete(egressRules).run();
  db.delete(egressRoutes).run();
  seeded = false;
  clock.__resetForTests();
  proxyFailures.clear();
  proxySuccesses.clear();
}
