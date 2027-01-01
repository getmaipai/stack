// BROWSER-02c: the browser session service. One hosted browser machine per session, on top of the sandbox
// network and lock (lib/sandbox.ts) and the builders in lib/browserMachine.ts. Each session owns a strict
// relay token and its own session listener on the gateway address, so Chromium's only way out is that pair.
// Design: docs/plans/hosted-browser-2026-11-28.md.
import { createServer } from "node:net";
import { issueRelayToken, startSessionListener } from "@/egress/relay";
import { BROWSER_MACHINE_PREFIX, browserMachineName, browserRunArgs } from "@/lib/browserMachine";
import { join } from "node:path";
import { SandboxImage, autoBuildOff, browserImageSources, imageNote } from "@/lib/sandboxImages";
import { SandboxError, clamp, realRunner, sandboxService, type ContainerRunner, type SandboxService } from "@/lib/sandbox";

/** How long a machine may take to come up before the start is a failure. Same budget as a Code machine. */
const START_TIMEOUT_MS = 120_000;
/** The declared egress purpose for a hosted browser (egress/types.ts), so its token resolves routes like any other caller. */
const BROWSER_PURPOSE = "browser.session";
const DEFAULT_BROWSER_CPUS = 2;
const DEFAULT_BROWSER_MEMORY_GB = 2;
const MIN_BROWSER_CPUS = 1;
const MAX_BROWSER_CPUS = 4;
const MIN_BROWSER_MEMORY_GB = 1;
const MAX_BROWSER_MEMORY_GB = 8;

/** A port nobody holds right now, found by asking the system. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => { const address = probe.address(); const port = typeof address === "object" && address !== null ? address.port : 0; probe.close(() => resolve(port)); });
  });
}

/** Last lines of a tool's output, short enough to sit inside one sentence. */
const tail = (text: string): string => text.trim().split("\n").slice(-3).join(" ").slice(0, 300);

/** A relay token and the listener that serves it; both are released when the session ends or fails to start. */
interface TokenHandle { revoke(): void }
interface ListenerHandle { port: number; stop(): void }

export interface BrowserSessionInfo {
  id: string;
  machine: string;
  state: "running";
  /** The route this session was told to use, or null when its token resolves the route per request. */
  egress: string | null;
  memory_gb: number;
  created_at: string;
  last_active_at: string;
}

export interface BrowserStartRequest {
  id: string;
  /** The route name every request from this session takes; unset means the route is chosen per request. */
  egress?: string;
  memoryGb?: number;
  cpus?: number;
  /** Site lists enforced at the relay. */
  /** False when a person drives the session (serviceWall/). */
  background?: boolean;
  allowHosts?: string[];
  denyHosts?: string[];
}

/** What Chromium needs to reach the outside: the gateway address, this session's listener port, and the strict token as its password. */
export interface BrowserProxy { host: string; port: number; password: string }

interface Session extends BrowserSessionInfo {
  cpus: number;
  /** Where the machine may reach the relay. */
  gateway: string;
  token: TokenHandle;
  listener: ListenerHandle;
  /** The strict token's password; kept so the proxy line never has to be parsed again. */
  password: string;
}

export class BrowserService {
  private readonly entries = new Map<string, Session>();
  private readonly now: () => number;

  constructor(
    private readonly sandbox: SandboxService,
    private readonly run: ContainerRunner,
    private readonly opts: { image: string; idleMs: number; now?: () => number; /** Builds the image when it is missing or old. */ images?: SandboxImage; /** Tests only: where the session listener binds when the gateway address is not on this computer. */ listenHost?: string },
  ) {
    this.now = opts.now ?? Date.now;
  }

  /** Builds the browser image in the background when it is missing or old. */
  async prepareImage(): Promise<void> { await this.opts.images?.ensure(); }

  /** Starts one browser machine: its own strict token, its own listener on the gateway, then the machine itself. Nothing is left behind when any step fails. */
  async start(req: BrowserStartRequest): Promise<BrowserSessionInfo> {
    const machine = browserMachineName(req.id);
    if (this.entries.has(req.id)) throw new SandboxError("exists", "A browser session with this id already exists. Stop it first or use another id.");
    const gateway = await this.sandbox.ensureNetwork();
    if (this.opts.images) {
      const state = await this.opts.images.ensure();
      if (state === "missing") throw new SandboxError("image_building", imageNote(this.opts.images, state).replace("sandbox image", "browser image"));
    }
    const memoryGb = clamp(req.memoryGb, DEFAULT_BROWSER_MEMORY_GB, MIN_BROWSER_MEMORY_GB, MAX_BROWSER_MEMORY_GB);
    const cpus = clamp(req.cpus, DEFAULT_BROWSER_CPUS, MIN_BROWSER_CPUS, MAX_BROWSER_CPUS);
    const token = issueRelayToken({ purpose: BROWSER_PURPOSE, ...(req.egress === undefined ? {} : { egress: req.egress }), strict: true, background: req.background ?? true, ...(req.allowHosts === undefined ? {} : { allowHosts: req.allowHosts }), ...(req.denyHosts === undefined ? {} : { denyHosts: req.denyHosts }) });
    const password = new URL(token.proxyUrl).password;
    let listener: ListenerHandle | undefined;
    try {
      // The gateway address only exists on this computer while a machine is on the sandbox network, so the machine
      // starts first with a port picked now, and the session listener takes that port once the address is up.
      const port = await freePort();
      const args = browserRunArgs({ id: req.id, image: this.opts.image, gateway, allowedPorts: [port], cpus, memoryGb });
      const started = await this.run(args, { timeoutMs: START_TIMEOUT_MS });
      if (started.code !== 0) {
        throw new SandboxError("start_failed", `The browser machine did not start (${tail(started.stderr) || "no message"}). Check that the container system is running and the browser image is built, then try again.`);
      }
      const failure = await this.sandbox.waitForLock(machine);
      if (failure) throw new SandboxError(failure.locked ? "lock_failed" : "start_failed", failure.message);
      listener = await startSessionListener(this.opts.listenHost ?? gateway, port);
      const stamp = new Date(this.now()).toISOString();
      const session: Session = {
        id: req.id, machine, state: "running", egress: req.egress ?? null, memory_gb: memoryGb,
        created_at: stamp, last_active_at: stamp, cpus, gateway, token, listener, password,
      };
      this.entries.set(req.id, session);
      return this.info(session);
    } catch (error) {
      await this.release(machine, token, listener);
      throw error;
    }
  }

  /** Reading a session counts as activity, so a session being watched is not closed for idleness. */
  get(id: string): BrowserSessionInfo { const session = this.need(id); session.last_active_at = new Date(this.now()).toISOString(); return this.info(session); }

  list(): BrowserSessionInfo[] { return [...this.entries.values()].map((session) => this.info(session)); }

  touch(id: string): void { this.need(id).last_active_at = new Date(this.now()).toISOString(); }

  /** Ends one session: its token stops working, its listener closes, its machine goes away. */
  async stop(id: string): Promise<void> {
    const session = this.need(id);
    this.entries.delete(id);
    await this.release(session.machine, session.token, session.listener);
  }

  /** Removes every browser machine nobody owns: a crash or a restart can leave machines behind. */
  async sweepOrphans(): Promise<string[]> {
    const listed = await this.run(["list", "--all", "--format", "json"]);
    if (listed.code !== 0) return [];
    let rows: unknown;
    try { rows = JSON.parse(listed.stdout); } catch { return []; }
    if (!Array.isArray(rows)) return [];
    const owned = new Set([...this.entries.values()].map((session) => session.machine));
    const removed: string[] = [];
    for (const row of rows) {
      const machine = machineOf(row);
      if (machine === undefined || !machine.startsWith(BROWSER_MACHINE_PREFIX) || owned.has(machine)) continue;
      await Promise.resolve(this.sandbox.discard(machine)).catch(() => undefined);
      removed.push(machine);
    }
    return removed;
  }

  /** Closes the sessions nobody has used for the idle time. Returns the ids closed. */
  async closeIdle(): Promise<string[]> {
    const closed: string[] = [];
    for (const session of [...this.entries.values()]) {
      if (this.now() - Date.parse(session.last_active_at) < this.opts.idleMs) continue;
      await this.stop(session.id);
      closed.push(session.id);
    }
    return closed;
  }

  /** The proxy line for one session, as Chromium wants it. */
  proxyFor(id: string): BrowserProxy {
    const session = this.need(id);
    return { host: session.gateway, port: session.listener.port, password: session.password };
  }

  private need(id: string): Session {
    const session = this.entries.get(id);
    if (!session) throw new SandboxError("not_found", "No browser session has this id. List the sessions and use one of those ids.");
    return session;
  }

  /** Only the plain facts go out: the token and the listener never reach a caller's JSON. */
  private info(session: Session): BrowserSessionInfo {
    const { id, machine, state, egress, memory_gb, created_at, last_active_at } = session;
    return { id, machine, state, egress, memory_gb, created_at, last_active_at };
  }

  /** Lets go of everything one session held: the token, the listener, the machine. */
  private async release(machine: string, token: TokenHandle, listener: ListenerHandle | undefined): Promise<void> {
    token.revoke();
    listener?.stop();
    await Promise.resolve(this.sandbox.discard(machine)).catch(() => undefined);
  }
}

/** A `container list` row's machine name: the configuration's id, or the row's own id. */
const machineOf = (row: unknown): string | undefined => {
  if (typeof row !== "object" || row === null) return undefined;
  const configuration = (row as { configuration?: unknown }).configuration;
  const inner = typeof configuration === "object" && configuration !== null ? (configuration as { id?: unknown }).id : undefined;
  const own = (row as { id?: unknown }).id;
  if (typeof inner === "string") return inner;
  return typeof own === "string" ? own : undefined;
};

let shared: BrowserService | undefined;
/** The one browser service for this Stack, on the same sandbox service the Code machines use. */
export function browserService(dataDir: string): BrowserService {
  if (shared) return shared;
  const image = process.env.STACK_BROWSER_IMAGE ?? "maipai-browser:local";
  const images = autoBuildOff() || process.env.STACK_BROWSER_IMAGE ? undefined : new SandboxImage(realRunner, { name: image, ...browserImageSources(), contextDir: join(dataDir, "sandbox-images", "browser") });
  shared = new BrowserService(sandboxService(dataDir), realRunner, { image, images, idleMs: Number(process.env.STACK_BROWSER_IDLE_MINUTES ?? 10) * 60_000 || 10 * 60_000 });
  return shared;
}
export function setBrowserServiceForTests(service: BrowserService | undefined): void { shared = service; }

/** Browser sessions run only while the switch is on. Orphans are swept at start; the hub reaper closes idle sessions. Returns a stop function. */
export function startBrowserSweeper(service: BrowserService, enabled: () => boolean, everyMs = 60_000): () => void {
  if (enabled()) {
    void service.sweepOrphans().catch(() => undefined);
    void service.prepareImage().catch(() => undefined);
  }
  // Idle sessions are closed by the hub reaper (closeBrowserSession), which also saves profiles and stops the display watch; closeIdle here would kill a session the hub still holds.
  void everyMs;
  return () => undefined;
}
