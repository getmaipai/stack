// BROWSER-23: is the hosted browser's screen (Xvfb) and Chromium still alive? One cheap look inside the machine every few seconds. If the screen or the browser is gone
// the picture can never come back by itself (Chromium dies with its screen), so the session is reported once: the viewer is told in words a person can read, the Health
// list gets one item with one fix, and one `browser.display` line goes to the log (process names and the screen's own last words, never page content).
import type { AttentionProblem, AttentionProvider } from "@/lib/attention";

export const XVFB_LOG = "/tmp/xvfb.log";
const CONTAINER_BIN = (): string => process.env.STACK_CONTAINER_BIN ?? "/opt/homebrew/bin/container";

/**
 * A shell test that is true when a process of that name is running. It reads each process's own name (`pgrep -x chromium` finds nothing in this image: busybox matches the full path, measured 2026-11-30, and the first version of this probe called a healthy browser stopped). A killed process is NOT running even though `pgrep` still lists it: the machine's first process
 * is `sleep infinity`, which never collects the children that die, so a dead Xvfb stays as a zombie (measured 2026-11-30: still listed 6 s after `kill -9`).
 */
export const runningTest = (name: string): string => `[ -n "$(for d in /proc/[0-9]*; do [ "$(cat $d/comm 2>/dev/null)" = ${name} ] && ! grep -q '^State:[[:space:]]*Z' $d/status 2>/dev/null && echo y; done)" ]`;

/** What runs inside the machine for one look. `pgrep` and `tail` are in the image's base. */
export const probeCommand = (): string =>
  `{ ${runningTest("Xvfb")} && echo screen=1 || echo screen=0; ${runningTest("chromium")} && echo browser=1 || echo browser=0; tail -c 300 ${XVFB_LOG} 2>/dev/null; true; }`;

export interface DisplayState { screen: boolean; browser: boolean; log: string }

/** Null when the machine did not answer (it is going away or busy): that is not a problem of the screen. */
export function parseProbe(out: string): DisplayState | null {
  const screen = /^screen=([01])$/m.exec(out); const browser = /^browser=([01])$/m.exec(out);
  if (!screen || !browser) return null;
  const log = out.split("\n").filter((l) => !/^(screen|browser)=[01]$/.test(l)).join("\n").trim();
  return { screen: screen[1] === "1", browser: browser[1] === "1", log };
}

export interface DisplayProblem { id: string; screen: boolean; browser: boolean; why: string; since: string }
const problems = new Map<string, DisplayProblem>();
export const displayProblems = (): DisplayProblem[] => [...problems.values()];
export const clearDisplayProblem = (id: string): void => { problems.delete(id); };

export function whyDead(state: DisplayState): string {
  const what = !state.screen ? "The virtual screen the browser is drawn on stopped" : "The browser program in this session stopped";
  return `${what}, so the picture cannot come back. Close this session and start a new one.`;
}

export const whyUnanswered = (): string => "The machine this session runs in stopped answering, so the picture cannot come back. Close this session and start a new one.";

export interface DisplayEvents { dead(why: string): void; recovered?(): void; log(entry: Record<string, unknown>): void }
/** `graceMs`: no verdict this long after the watch starts (a machine under load can take 40 s to bring everything up). `strikes`: bad looks in a row, one `intervalMs` apart. `silentStrikes`: looks with no answer in a row before the machine itself is reported dead. */
export interface DisplayOptions { intervalMs?: number; strikes?: number; graceMs?: number; silentStrikes?: number; now?: () => number }
export const DISPLAY_GRACE_MS = 45_000;
export const DISPLAY_SILENT_STRIKES = 6;

/** A frozen machine hangs `container exec` forever, so the look gets `timeoutMs` (default 8 s) and the child is killed when it runs out. */
export async function lookInMachine(machine: string, timeoutMs = 8000): Promise<string | null> {
  const child = Bun.spawn([CONTAINER_BIN(), "exec", "--user", "agent", machine, "sh", "-c", probeCommand()], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const out = await Promise.race([
      new Response(child.stdout).text(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    if (out === null) { child.kill(); await child.exited; return null; }
    await child.exited;
    return out;
  } catch { child.kill(); return null; }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

/** One session's watch. `strikes` bad looks in a row make a report (one bad look can be a machine that is busy); it reports once. */
export class DisplayWatch {
  private bad = 0;
  private silent = 0;
  private reported = false;
  private startedAt: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  constructor(private readonly id: string, private readonly look: () => Promise<string | null>, private readonly events: DisplayEvents, private readonly o: DisplayOptions = {}) { this.startedAt = (o.now ?? Date.now)(); }

  start(): void { if (this.timer === null) { this.timer = setInterval(() => { void this.check(); }, this.o.intervalMs ?? 5000); (this.timer as { unref?: () => void }).unref?.(); } }
  stop(): void { if (this.timer !== null) clearInterval(this.timer); this.timer = null; clearDisplayProblem(this.id); }
  get dead(): string | null { return problems.get(this.id)?.why ?? null; }

  async check(): Promise<void> {
    const out = await this.look().catch(() => null);
    const state = out === null ? null : parseProbe(out);
    if (state === null) {
      this.silent += 1;
      if (this.reported || this.silent < (this.o.silentStrikes ?? DISPLAY_SILENT_STRIKES)) return;
      if ((this.o.now ?? Date.now)() - this.startedAt < (this.o.graceMs ?? DISPLAY_GRACE_MS)) return;
      this.reported = true;
      const why = whyUnanswered();
      problems.set(this.id, { id: this.id, screen: false, browser: false, why, since: new Date().toISOString() });
      this.events.log({ event: "browser.display", session: this.id, unanswered: true });
      this.events.dead(why);
      return;
    }
    this.silent = 0;
    if (state.screen && state.browser) {
      this.bad = 0;
      if (this.reported) { this.reported = false; clearDisplayProblem(this.id); this.events.log({ event: "browser.display", session: this.id, recovered: true }); this.events.recovered?.(); }
      return;
    }
    if (this.reported) return;
    if ((this.o.now ?? Date.now)() - this.startedAt < (this.o.graceMs ?? DISPLAY_GRACE_MS)) return;
    this.bad += 1;
    if (this.bad < (this.o.strikes ?? 3)) return;
    this.reported = true;
    const why = whyDead(state);
    problems.set(this.id, { id: this.id, screen: state.screen, browser: state.browser, why, since: new Date().toISOString() });
    this.events.log({ event: "browser.display", session: this.id, screen: state.screen, browser: state.browser, screenSaid: state.log.slice(-200) });
    this.events.dead(why);
  }
}

/** The Health source: one item per session whose screen or browser is gone, with the one fix (the Browser screen, where the session is closed). */
export function browserDisplayProvider(): AttentionProvider {
  return {
    id: "browser-display", prefix: "browser.display.",
    collect: (): AttentionProblem[] => displayProblems().map((p) => ({
      code: `browser.display.${p.id}`, severity: "warning" as const, title: "A hosted browser stopped drawing",
      text: p.why, cause: !p.screen ? "The machine's virtual screen (Xvfb) is no longer running." : "The browser program (Chromium) is no longer running in the machine.",
      fix: { label: "Open Browser sessions", action: "open_screen" as const, screen: "browser" },
    })),
  };
}

export const DEAD_SESSION_REAP_MS = 60_000;
/** After a session is reported dead, close it unless it recovers first: a frozen machine would otherwise stay running for good. Returns a handle to cancel. */
export function reapWhenDead(afterMs: number, close: () => Promise<void>): { cancel(): void } {
  const timer = setTimeout(() => { void close().catch(() => undefined); }, afterMs);
  (timer as { unref?: () => void }).unref?.();
  return { cancel: () => clearTimeout(timer) };
}
