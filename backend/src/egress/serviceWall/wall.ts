// SERVICE-WALL-01: the one household limiter for YouTube and the skip services. Every request to a covered host asks
// here first (egress/door.ts and egress/relay.ts). A block stops that service on that exit for block_hours, with no
// probe and no early end; daily caps are household wide over a rolling 24 hours; background work goes one request at
// a time and runs out first; nothing here retries or picks another exit. It fails closed.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "@/lib/fs";
import { dirname, join } from "node:path";
import { dataDir } from "@/lib/paths";
import { log } from "@/lib/log";
import { egressError } from "../types";
import { classifyHost, type RequestKind, type ServiceGroup } from "./hosts";
import { exit_share, health_window_hours, limits, min_interval_ms } from "./record";
import { listRoutes, loadForResolve } from "../store";
import { DIRECT } from "../types";

export type BlockSignal = "http_429" | "captcha" | "bot_check" | "sign_in_wall" | "http_403_fresh_address" | "three_failures_in_a_row";

const GROUPS: ServiceGroup[] = ["youtube", "sponsorblock", "dearrow", "dislikes"];
const EVERY_EXIT = "*";
const DAY_MS = 24 * 60 * 60_000;
const MINUTE_MS = 60_000;
const FAILURES_TO_STOP = 3;
let spacingDisabledForTests = false;
/** A background slot nobody gave back is taken back, so one leak cannot halt every background request. */
const SLOT_MAX_MS = 15 * MINUTE_MS;

interface Bucket { at: number; kind: RequestKind; background: boolean; personStarted?: boolean; n: number; exit?: string }
interface HealthEvent { at: number; exit: string; result: "success" | "failure" | "block"; n?: number }
interface State { stops: Record<string, number>; failures: Record<string, number>; counts: Bucket[]; health?: HealthEvent[]; signals?: Record<string, string> }

export interface Ticket {
  group: ServiceGroup;
  exit: string;
  /** A connection opened. Only for a caller with nothing else to judge by (a browser session). */
  opened(): void;
  /** Judge a reply. True means this reply stopped the exit (do not follow it). */
  reply(status: number, url: string, location: string | null): boolean;
  /** The request failed without an answer (not a cancel, not a dead route). */
  failed(): void;
  /** Give the background slot back. Safe to call more than once. */
  release(): void;
}

export interface BeginInput {
  host: string;
  purpose: string;
  /** `direct` or the route's id. */
  exit: string;
  /** False only for a request a person made. */
  background: boolean;
  /** Person-started downloads are background paced but may fetch media bytes. */
  personStarted?: boolean;
  signal?: AbortSignal;
  /** Requests with the same owner share the background slot (one child program's connections). */
  owner?: object | string;
}

export interface ChargeInput { host: string; purpose: string; exit: string; background: boolean; }

const stopListeners = new Set<(group: ServiceGroup, exit: string) => void>();
/** Called when a stop starts, to close what is already open on that route. */
export function onServiceStop(listener: (group: ServiceGroup, exit: string) => void): void { stopListeners.add(listener); }

const until = (end: number): string => new Date(end).toISOString();
const key = (group: ServiceGroup, exit: string): string => `${group} ${exit}`;

export class ServiceWall {
  private state: State;
  private readonly now: () => number;
  private readonly file: string;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly spacing: boolean;
  private nextBackgroundApiStart = 0;
  private lastPersonRequest = 0;
  private backgroundApiQueue: Promise<void> = Promise.resolve();
  private holder: object | string | null = null;
  private held = 0;
  private generation = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private waiters = new Set<() => void>();

  constructor(options: { file?: string; now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; spacing?: boolean } = {}) {
    this.file = options.file ?? join(dataDir, "service-wall.json");
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms, signal) => new Promise<void>((resolve, reject) => { const timer = setTimeout(resolve, ms); signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason ?? new Error("Cancelled.")); }, { once: true }); }));
    this.spacing = options.spacing ?? !spacingDisabledForTests;
    this.state = this.load();
  }

  private load(): State {
    if (!existsSync(this.file)) return { stops: {}, failures: {}, counts: [], health: [], signals: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as State;
      if (!parsed || typeof parsed.stops !== "object" || typeof parsed.failures !== "object" || !Array.isArray(parsed.counts)) throw new Error("bad shape");
      return { ...parsed, health: Array.isArray(parsed.health) ? parsed.health : [], signals: parsed.signals ?? {} };
    } catch {
      log("service wall: the saved state cannot be read, so every covered service is stopped for a day on every exit");
      const end = this.now() + limits.block_hours * 60 * MINUTE_MS;
      const state: State = { stops: Object.fromEntries(GROUPS.map((group) => [key(group, EVERY_EXIT), end])), failures: {}, counts: [], health: [], signals: {} };
      this.state = state;
      try { this.save(); } catch { /* requests are refused while it cannot be written */ }
      return state;
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state), { mode: 0o600 });
      chmodSync(`${this.file}.tmp`, 0o600);
      renameSync(`${this.file}.tmp`, this.file);
    } catch {
      throw egressError("service_stopped", { message: "The Stack could not save its request limits, so nothing was sent. Check that the Stack data folder can be written." });
    }
  }

  /** When the stop for this service on this exit ends, or null. */
  stoppedUntil(group: ServiceGroup, exit: string): number | null {
    const end = Math.max(this.state.stops[key(group, exit)] ?? 0, this.state.stops[key(group, EVERY_EXIT)] ?? 0);
    return end > this.now() ? end : null;
  }

  private exitName(exit: string): string {
    return exit === DIRECT ? "the home connection" : listRoutes().find((item) => item.id === exit)?.name ?? exit;
  }

  private refusalMessage(group: ServiceGroup, exit: string): string {
    const end = this.stoppedUntil(group, exit);
    const name = this.exitName(exit);
    const alternates = (exit !== DIRECT && this.stoppedUntil(group, DIRECT) === null)
      || listRoutes().some((item) => !item.paused && item.id !== exit && this.stoppedUntil(group, item.id) === null);
    return `This service pushed back on ${name} until ${until(end!)}. Wait until then.${alternates ? " Ask again to use another route." : ""}`;
  }
  private refuseIfStopped(group: ServiceGroup, exit: string): void {
    const end = this.stoppedUntil(group, exit);
    if (end !== null) throw egressError("service_stopped", { message: this.refusalMessage(group, exit) });
  }

  private refuseIfCapped(kind: RequestKind, background: boolean, exit: string, personStarted = false, additional = 1): void {
    if (kind !== "api" && background && !personStarted) throw egressError("service_cap", { message: "Pictures and video from this service are only fetched for what a person opens. Open it to load it." });
    const edge = this.now() - DAY_MS;
    this.state.counts = this.state.counts.filter((bucket) => bucket.at > edge);
    const total = (filter: (bucket: Bucket) => boolean): number => this.state.counts.filter(filter).reduce((sum, bucket) => sum + bucket.n, 0);
    const cap = kind === "image" ? limits.daily_cap_images : kind === "stream" ? limits.daily_cap_stream_ranges : limits.daily_cap_household;
    const householdUsed = total((b) => b.kind === kind);
    const isBackground = background && !personStarted;
    const backgroundUsed = kind === "api" && isBackground ? total((b) => b.kind === "api" && b.background && !b.personStarted) : 0;
    const routes = loadForResolve().routes.filter((route) => !route.paused);
    const share = routes.length + 1 >= 2 ? exit_share : 1;
    const exitUsed = total((b) => b.kind === kind && b.exit === exit);
    const exitCap = Math.floor(cap * share);
    const which = householdUsed + additional > cap ? `the household cap (${cap})` : isBackground && backgroundUsed + additional > limits.daily_cap_background ? `the background cap (${limits.daily_cap_background})` : isBackground && exitUsed + additional > exitCap ? `the share (${exitCap}) of ${this.exitName(exit)}` : null;
    if (which !== null) throw egressError("service_cap", { message: `YouTube reached ${which}; nothing was sent through ${this.exitName(exit)}. Try again tomorrow.` });
  }

  private count(kind: RequestKind, background: boolean, exit: string, personStarted = false): void {
    // Dated at the end of its minute, so a request never leaves the 24 hour window early.
    const at = (Math.floor(this.now() / MINUTE_MS) + 1) * MINUTE_MS;
    const bucket = this.state.counts.find((b) => b.at === at && b.kind === kind && b.background === background && b.personStarted === personStarted && b.exit === exit);
    if (bucket) bucket.n += 1; else this.state.counts.push({ at, kind, background, personStarted, n: 1, exit });
    this.save();
  }

  /** One background holder at a time; returns the release for this use of the slot. */
  private async slot(owner: object | string, expires: boolean, signal?: AbortSignal): Promise<() => void> {
    while (this.holder !== null && this.holder !== owner) {
      if (signal?.aborted) throw signal.reason ?? new Error("Cancelled.");
      await new Promise<void>((resolve) => {
        const wake = (): void => { this.waiters.delete(wake); signal?.removeEventListener("abort", wake); resolve(); };
        this.waiters.add(wake);
        signal?.addEventListener("abort", wake, { once: true });
      });
    }
    if (signal?.aborted) throw signal.reason ?? new Error("Cancelled.");
    if (this.holder === null) {
      this.holder = owner;
      if (expires) { this.timer = setTimeout(() => this.free(), SLOT_MAX_MS); this.timer.unref?.(); }
    }
    this.held += 1;
    const generation = this.generation;
    let released = false;
    return () => {
      if (released || generation !== this.generation) return;
      released = true;
      this.held -= 1;
      if (this.held === 0) this.free();
    };
  }

  private free(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.holder = null;
    this.held = 0;
    this.generation += 1;
    for (const wake of [...this.waiters]) wake();
  }

  /** Ask before sending. Null when the host is not covered; throws EgressError when nothing may be sent. */
  async begin(input: BeginInput): Promise<Ticket | null> {
    const match = classifyHost(input.host, input.purpose);
    if (match === null) return null;
    const { group, kind } = match;
    const { exit, background } = input;
    this.refuseIfStopped(group, exit);
    this.refuseIfCapped(kind, background, exit, input.personStarted);
    const release = background && !input.personStarted ? await this.slot(input.owner ?? {}, input.owner === undefined, input.signal) : (): void => {};
    try {
      if (group === "youtube" && kind === "api" && input.purpose !== "browser.session" && this.spacing && min_interval_ms > 0) {
        if (background && !input.personStarted) {
          let releasePace!: () => void;
          const pace = new Promise<void>((resolve) => { releasePace = resolve; });
          const previous = this.backgroundApiQueue;
          this.backgroundApiQueue = previous.then(() => pace);
          await previous;
          try {
            while (true) {
              const start = Math.max(this.now(), this.nextBackgroundApiStart, this.lastPersonRequest + min_interval_ms);
              const delay = start - this.now();
              if (delay <= 0) { this.nextBackgroundApiStart = start + min_interval_ms; break; }
              await this.sleep(delay, input.signal);
            }
          } finally { releasePace(); }
        } else {
          this.lastPersonRequest = this.now();
        }
      }
      if (input.signal?.aborted) throw input.signal.reason ?? new Error("Cancelled.");
      // Again: a stop or the last of the cap may have arrived while this one waited.
      this.refuseIfStopped(group, exit);
      this.refuseIfCapped(kind, background, exit, input.personStarted);
      this.count(kind, background, exit, input.personStarted);
    } catch (error) {
      release();
      throw error;
    }
    return {
      group,
      exit,
      opened: () => this.success(group, exit),
      reply: (status, url, location) => this.judge(group, exit, status, url, location),
      failed: () => this.failure(group, exit),
      release,
    };
  }

  /** Charge extra API work represented inside one child request, without pacing or taking a background slot. */
  charge(input: ChargeInput, n: number): void {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("Request charge must be a non-negative integer.");
    if (n === 0) return;
    const match = classifyHost(input.host, input.purpose);
    if (match === null) return;
    const { group, kind } = match;
    this.refuseIfStopped(group, input.exit);
    this.refuseIfCapped(kind, input.background, input.exit, false, n);
    for (let i = 0; i < n; i += 1) this.count(kind, input.background, input.exit);
  }

  private judge(group: ServiceGroup, exit: string, status: number, url: string, location: string | null): boolean {
    let signal: BlockSignal | null = null;
    if (location !== null) {
      try {
        const from = new URL(url);
        const to = new URL(location, from);
        if (to.pathname.startsWith("/sorry") && /(^|\.)(google\.[a-z.]+|youtube\.com)$|\.invalid$/.test(to.hostname)) signal = "captcha";
        else if (to.hostname === "accounts.google.com" && from.hostname !== to.hostname) signal = "sign_in_wall";
      } catch { /* an unusable Location is the caller's problem */ }
    }
    if (status === 429) signal = "http_429";
    if (status === 403) {
      const expire = Number(new URL(url).searchParams.get("expire"));
      // An address past its own expiry is not a block: the caller may look up one fresh address. A 403 on that one stops.
      if (expire > 0 && expire * 1000 <= this.now()) return false;
      signal = "http_403_fresh_address";
    }
    if (signal !== null) { this.reportBlock(group, exit, signal); return true; }
    if (status >= 500) this.failure(group, exit);
    else if (status >= 200 && status < 400) this.success(group, exit);
    return false;
  }

  /** For callers that read what the wall cannot: a page body or a child program's messages. */
  reportBlock(group: ServiceGroup, exit: string, signal: BlockSignal): number {
    const end = this.now() + limits.block_hours * 60 * MINUTE_MS;
    this.state.stops[key(group, exit)] = end;
    if (group === "youtube") this.state.signals![exit] = signal;
    if (group === "youtube") this.healthEvent(exit, "block");
    delete this.state.failures[key(group, exit)];
    log(`service wall: ${group} stopped until ${until(end)} (${signal})`);
    this.save();
    for (const listener of stopListeners) listener(group, exit);
    return end;
  }

  failure(group: ServiceGroup, exit: string): void {
    const at = key(group, exit);
    this.state.failures[at] = (this.state.failures[at] ?? 0) + 1;
    if (group === "youtube") this.healthEvent(exit, "failure", true);
    if (this.state.failures[at] >= FAILURES_TO_STOP) this.reportBlock(group, exit, "three_failures_in_a_row");
    else this.save();
  }

  success(group: ServiceGroup, exit: string): void {
    const hadFailures = this.state.failures[key(group, exit)] !== undefined;
    if (group === "youtube") this.healthEvent(exit, "success", hadFailures);
    if (!hadFailures) return;
    delete this.state.failures[key(group, exit)];
    this.save();
  }

  health(exit: string): number {
    this.pruneHealth();
    const events = this.state.health!.filter((event) => event.exit === exit);
    const ok = events.filter((event) => event.result === "success").reduce((sum, event) => sum + (event.n ?? 1), 0);
    const failed = events.filter((event) => event.result === "failure").reduce((sum, event) => sum + (event.n ?? 1), 0);
    const blocks = events.filter((event) => event.result === "block").reduce((sum, event) => sum + (event.n ?? 1), 0);
    return (ok + 1) / (ok + failed + blocks * 5 + 1);
  }

  signal(exit: string): string | null { return this.state.signals?.[exit] ?? null; }

  private pruneHealth(): void {
    this.state.health ??= [];
    const edge = this.now() - health_window_hours * 60 * MINUTE_MS;
    this.state.health = this.state.health.filter((event) => event.at > edge);
  }

  private healthEvent(exit: string, result: HealthEvent["result"], persist = true): void {
    this.pruneHealth();
    const at = Math.floor(this.now() / 3_600_000) * 3_600_000;
    const bucket = this.state.health!.find((event) => event.at === at && event.exit === exit && event.result === result);
    if (bucket) bucket.n = (bucket.n ?? 1) + 1;
    else this.state.health!.push({ at, exit, result, n: 1 } as HealthEvent);
    if (persist) this.save();
  }

  exits(): Array<{ exit: string; resting_until: number | null; today: number; share_used: number; health: number; signal: string | null }> {
    const routes = listRoutes();
    const ids = [DIRECT, ...routes.map((route) => route.id)];
    const edge = this.now() - DAY_MS;
    this.state.counts = this.state.counts.filter((bucket) => bucket.at > edge);
    const cap = limits.daily_cap_household;
    const share = routes.filter((route) => !route.paused).length + 1 >= 2 ? exit_share : 1;
    return ids.map((exit) => {
      const today = this.state.counts.filter((bucket) => bucket.exit === exit && bucket.kind === "api").reduce((sum, bucket) => sum + bucket.n, 0);
      return { exit, resting_until: this.stoppedUntil("youtube", exit), today, share_used: Math.min(1, today / Math.max(1, Math.floor(cap * share))), health: this.health(exit), signal: this.signal(exit) };
    });
  }
}

let singleton: ServiceWall | null = null;
export function serviceWall(): ServiceWall { return singleton ??= new ServiceWall(); }
export function resetServiceWallForTests(): void { singleton = null; }
export function __setServiceWallForTests(wall: ServiceWall): void { singleton = wall; }
/** Test preload only: shared tests skip the production pacing delay. */
export function __disableServiceWallSpacingForTestsOnly(): void { spacingDisabledForTests = true; singleton = null; }
