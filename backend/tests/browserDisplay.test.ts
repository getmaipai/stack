import { describe, expect, test } from "bun:test";
import { DisplayWatch, XVFB_LOG, browserDisplayProvider, clearDisplayProblem, displayProblems, parseProbe, probeCommand, runningTest } from "@/lib/browserDisplay";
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
    expect(probeCommand()).toContain(runningTest("Xvfb")); expect(runningTest("Xvfb")).toContain("State:"); expect(probeCommand()).toContain(XVFB_LOG); });
});

describe("DisplayWatch", () => {
  const make = (answers: Array<string | null>) => {
    const told: string[] = []; const logged: Array<Record<string, unknown>> = [];
    let n = 0;
    const watch = new DisplayWatch("s1", async () => answers[Math.min(n++, answers.length - 1)] ?? null, { dead: (why) => told.push(why), log: (e) => logged.push(e) }, { intervalMs: 1_000_000, strikes: 2 });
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
    const watch = new DisplayWatch("s2", async () => "screen=0\nbrowser=0\n", { dead: () => undefined, log: () => undefined }, { intervalMs: 1_000_000, strikes: 1 });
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
