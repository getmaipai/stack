import { describe, expect, test } from "bun:test";
import { DisplayWatch, XVFB_LOG, lookInMachine, reapWhenDead, browserDisplayProvider, clearDisplayProblem, displayProblems, parseProbe, probeCommand, runningTest } from "@/lib/browserDisplay";
import { screenCommand } from "@/lib/browserDriver";
import { BrowserCapture, STALL_MS, type CaptureRun } from "@/lib/browserCapture";
import type { TsUnit } from "@/lib/mpegTs";

describe("the virtual screen's start line (BROWSER-23)", () => {
  test("removes a lock and socket left by a screen that is not running, keeps what the screen says in a file, and starts only when none runs", () => {
    const line = screenCommand();
    expect(line).toContain(runningTest("Xvfb"));
    expect(line).toContain("rm -f /tmp/.X99-lock /tmp/.X11-unix/X99");
    expect(line).toContain(XVFB_LOG);
    expect(line).not.toContain(">/dev/null 2>&1 &)"); // the screen's own words are no longer thrown away
  });
});

describe("the probe", () => {
  test("reads the screen, the browser and the screen's last words", () => {
    expect(parseProbe("screen=1\nbrowser=1\n")).toEqual({ screen: true, browser: true, log: "" });
    expect(parseProbe("screen=0\nbrowser=1\nXIO: fatal IO error\n")).toEqual({ screen: false, browser: true, log: "XIO: fatal IO error" });
    expect(parseProbe("")).toBeNull(); // the machine did not answer: say nothing
  });
  test("is one short command, and a killed screen (a zombie until something collects it) does not count as running", () => {
    expect(probeCommand()).toContain(runningTest("Xvfb")); expect(runningTest("Xvfb")).toContain("State:"); expect(runningTest("chromium")).not.toContain("pgrep"); expect(runningTest("chromium")).toContain("/comm"); expect(probeCommand()).toContain(XVFB_LOG); });
});

describe("DisplayWatch", () => {
  const make = (answers: Array<string | null>) => {
    const told: string[] = []; const logged: Array<Record<string, unknown>> = [];
    let n = 0;
    const watch = new DisplayWatch("s1", async () => answers[Math.min(n++, answers.length - 1)] ?? null, { dead: (why) => told.push(why), log: (e) => logged.push(e) }, { intervalMs: 1_000_000, strikes: 2, graceMs: 0 });
    return { watch, told, logged, calls: () => n };
  };
  test("a healthy session says nothing", async () => {
    const { watch, told } = make(["screen=1\nbrowser=1\n"]);
    await watch.check(); await watch.check(); await watch.check();
    expect(told).toEqual([]); expect(displayProblems().length).toBe(0);
  });
  test("a screen that is down on two looks in a row is reported once, in words a person can read, and logged without page content", async () => {
    clearDisplayProblem("s1");
    const { watch, told, logged } = make(["screen=0\nbrowser=1\nXIO: fatal IO error 11\n"]);
    await watch.check(); expect(told).toEqual([]);
    await watch.check(); await watch.check();
    expect(told.length).toBe(1);
    expect(told[0]).toContain("screen");
    expect(told[0]).toMatch(/Close this session and start a new one/);
    expect(told[0]).not.toContain("—");
    expect(logged.length).toBe(1);
    expect(logged[0]).toMatchObject({ event: "browser.display", session: "s1", screen: false, browser: true });
    expect(displayProblems().map((p) => p.id)).toEqual(["s1"]);
    clearDisplayProblem("s1");
  });
  test("one bad look that recovers is forgotten, and a machine that does not answer is not a problem", async () => {
    const { watch, told } = make(["screen=0\nbrowser=1\n", "screen=1\nbrowser=1\n", null, null, null]);
    for (let i = 0; i < 5; i++) await watch.check();
    expect(told).toEqual([]);
  });
  test("a browser that exited while the screen stayed is reported as the browser", async () => {
    clearDisplayProblem("s1");
    const { watch, told } = make(["screen=1\nbrowser=0\n"]);
    await watch.check(); await watch.check();
    expect(told[0]).toContain("browser");
    clearDisplayProblem("s1");
  });
  test("the health source lists an open problem with one fix, and nothing when there is none", async () => {
    clearDisplayProblem("s2");
    const watch = new DisplayWatch("s2", async () => "screen=0\nbrowser=0\n", { dead: () => undefined, log: () => undefined }, { intervalMs: 1_000_000, strikes: 1, graceMs: 0 });
    await watch.check();
    const found = await browserDisplayProvider().collect({ now: new Date(), hardware: async () => ({}) as never });
    expect(found.length).toBe(1);
    expect(found[0]!.code).toBe("browser.display.s2");
    expect(found[0]!.fix).toMatchObject({ action: "open_screen", screen: "browser" });
    expect(found[0]!.text).not.toContain("—");
    clearDisplayProblem("s2");
    expect(await browserDisplayProvider().collect({ now: new Date(), hardware: async () => ({}) as never })).toEqual([]);
  });
});

describe("the watch never calls a starting or recovered browser dead (BROWSER-23 regression)", () => {
  test("no verdict during the startup grace, however many bad looks", async () => {
    let t = 0; const told: string[] = [];
    const w = new DisplayWatch("g1", async () => "screen=1\nbrowser=0\n", { dead: (why) => told.push(why), log: () => undefined }, { strikes: 3, graceMs: 45_000, now: () => t });
    for (t = 0; t < 40_000; t += 5000) await w.check();
    expect(told).toEqual([]);
    t = 46_000; await w.check(); await w.check(); expect(told).toEqual([]); // two bad looks are not enough
    await w.check(); expect(told.length).toBe(1);
    clearDisplayProblem("g1");
  });
  test("a browser reported dead that is alive on a later look is cleared and the viewers are told", async () => {
    let alive = false; const told: string[] = [];
    const w = new DisplayWatch("g2", async () => (alive ? "screen=1\nbrowser=1\n" : "screen=1\nbrowser=0\n"), { dead: () => told.push("dead"), recovered: () => told.push("recovered"), log: () => undefined }, { strikes: 2, graceMs: 0 });
    await w.check(); await w.check(); expect(told).toEqual(["dead"]); expect(displayProblems().some((p) => p.id === "g2")).toBe(true);
    alive = true; await w.check();
    expect(told).toEqual(["dead", "recovered"]); expect(displayProblems().some((p) => p.id === "g2")).toBe(false);
  });
  test("a capture suspended by a dead screen starts again on recovery, but not one the viewer stopped", async () => {
    const runs: Array<{ stopped: boolean }> = [];
    const spawn = (() => { const r = { stopped: false }; runs.push(r); return { async stop() { r.stopped = true; } }; }) as never;
    const told: string[] = [];
    const mk = () => new BrowserCapture("m", { width: 2000, height: 1250 }, { send: () => undefined, soundUnavailable: () => undefined, gone: () => undefined, restarted: () => told.push("restarted") }, spawn);
    const a = mk(); a.start(); await a.suspend(); expect(runs.length).toBe(1); a.revive(); expect(runs.length).toBe(2); expect(told).toContain("restarted"); await a.stop();
    const b = mk(); b.start(); await b.stop(); b.revive(); expect(runs.length).toBe(3); // b made one run and revive did nothing
  });
});

describe("a picture that froze (BROWSER-23)", () => {
  const unit = (pts: number): TsUnit => ({ kind: "video", ptsMs: pts, key: true, data: new Uint8Array([0, 0, 0, 1, 9]) } as TsUnit);
  test("no picture for STALL_MS while the run is alive restarts the run and tells the page; a few stalls in a row end it with a sentence", () => {
    let t = 1_000;
    const runs: Array<{ onUnit: (u: TsUnit) => void; stopped: boolean }> = [];
    const spawn = ((_m: string, _s: unknown, _o: unknown, onUnit: (u: TsUnit) => void): CaptureRun => { const r = { onUnit, stopped: false }; runs.push(r); return { async stop() { r.stopped = true; } }; }) as never;
    const told: string[] = [];
    const capture = new BrowserCapture("m", { width: 2000, height: 1250 }, { send: () => undefined, soundUnavailable: () => told.push("sound"), gone: (why) => told.push(`gone:${why}`), restarted: () => told.push("restarted") }, spawn, () => t);
    capture.start();
    runs[0]!.onUnit(unit(0));
    t += STALL_MS - 1; capture.checkStall(); expect(runs.length).toBe(1);
    t += 2; capture.checkStall();
    expect(runs.length).toBe(2); expect(runs[0]!.stopped).toBe(true); expect(told).toContain("restarted");
    runs[1]!.onUnit(unit(0));
    for (let i = 0; i < 6; i++) { t += STALL_MS * 3 + 1; capture.checkStall(); }
    expect(told.some((x) => x.startsWith("gone:") && x.includes("picture stopped"))).toBe(true);
  });
});

describe("a machine that stops answering", () => {
  const watchOf = (answers: Array<string | null>, id = "mute", recovered?: () => void) => {
    const told: string[] = []; const logged: Array<Record<string, unknown>> = [];
    let n = 0;
    const watch = new DisplayWatch(id, async () => answers[Math.min(n++, answers.length - 1)] ?? null, { dead: (why) => told.push(why), recovered, log: (e) => logged.push(e) }, { intervalMs: 1_000_000, strikes: 2, graceMs: 0, silentStrikes: 6 });
    return { watch, told, logged };
  };
  test("six looks in a row with no answer are reported once, in words a person can read, and logged", async () => {
    clearDisplayProblem("mute");
    const { watch, told, logged } = watchOf([null]);
    for (let i = 0; i < 5; i++) await watch.check();
    expect(told).toEqual([]);
    await watch.check(); await watch.check();
    expect(told.length).toBe(1);
    expect(told[0]).toContain("stopped answering");
    expect(told[0]).toMatch(/Close this session and start a new one/);
    expect(told[0]).not.toContain("—");
    expect(logged).toEqual([{ event: "browser.display", session: "mute", unanswered: true }]);
    expect(displayProblems().map((p) => p.id)).toEqual(["mute"]);
    clearDisplayProblem("mute");
  });
  test("five silent looks and then an answer report nothing, and the count starts again", async () => {
    clearDisplayProblem("mute");
    const { watch, told } = watchOf([null, null, null, null, null, "screen=1\nbrowser=1\n", null, null, null, null, null]);
    for (let i = 0; i < 11; i++) await watch.check();
    expect(told).toEqual([]);
  });
  test("silence inside the start-up grace window is not a verdict", async () => {
    clearDisplayProblem("mute");
    const told: string[] = [];
    const watch = new DisplayWatch("mute", async () => null, { dead: (why) => told.push(why), log: () => undefined }, { intervalMs: 1_000_000, strikes: 2, graceMs: 60_000, silentStrikes: 2, now: () => 1000 });
    for (let i = 0; i < 6; i++) await watch.check();
    expect(told).toEqual([]);
    clearDisplayProblem("mute");
  });
  test("a machine that answers healthy after being reported clears the problem and says it recovered", async () => {
    clearDisplayProblem("mute");
    let recovered = 0;
    const { watch } = watchOf([null, null, null, null, null, null, "screen=1\nbrowser=1\n"], "mute", () => { recovered += 1; });
    for (let i = 0; i < 7; i++) await watch.check();
    expect(recovered).toBe(1);
    expect(displayProblems().length).toBe(0);
  });
  test("lookInMachine stops asking after its time limit and leaves no process behind", async () => {
    const dir = await Bun.$`mktemp -d`.text(); const base = dir.trim();
    await Bun.write(`${base}/fake.sh`, `#!/bin/sh\necho $$ > ${base}/pid\nexec sleep 30\n`);
    await Bun.$`chmod +x ${base}/fake.sh`;
    const before = process.env.STACK_CONTAINER_BIN; process.env.STACK_CONTAINER_BIN = `${base}/fake.sh`;
    try {
      const started = Date.now();
      expect(await lookInMachine("m", 300)).toBeNull();
      expect(Date.now() - started).toBeLessThan(3000);
      const pid = Number((await Bun.file(`${base}/pid`).text()).trim());
      await Bun.sleep(200);
      let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
      expect(alive).toBe(false);
    } finally { if (before === undefined) delete process.env.STACK_CONTAINER_BIN; else process.env.STACK_CONTAINER_BIN = before; }
  });
});

describe("a dead session is closed after a while so its machine does not linger", () => {
  test("closes once after the delay, and never when cancelled first", async () => {
    let closed = 0;
    const kept = reapWhenDead(40, async () => { closed += 1; });
    const cancelled = reapWhenDead(40, async () => { closed += 10; });
    cancelled.cancel();
    await Bun.sleep(120);
    expect(closed).toBe(1);
    kept.cancel();
  });
  test("a close that fails or hangs is swallowed", async () => {
    const failing = reapWhenDead(10, async () => { throw new Error("gone"); });
    const hanging = reapWhenDead(10, () => new Promise<void>(() => undefined));
    await Bun.sleep(60);
    failing.cancel(); hanging.cancel();
  });
});
