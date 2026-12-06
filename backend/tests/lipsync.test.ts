import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAST_LIPSYNC_COMMIT, __setLipsyncProbeForTests, __setLipsyncRunnerForTests, installLipsync, lipsync, lipsyncArgs, lipsyncEnv, lipsyncAvailableOn } from "@/video/lipsync";

let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "lipsync-")); process.env.LIPSYNC_ROOT_OVERRIDE = root; __setLipsyncProbeForTests(async () => 6.5); });
afterEach(() => { __setLipsyncRunnerForTests(null); delete process.env.LIPSYNC_ROOT_OVERRIDE; });
function installed() {
  const tool = join(root, "fast-lipsync");
  mkdirSync(join(tool, "models", "coreml", "musetalk_unet_b8.mlpackage"), { recursive: true }); mkdirSync(join(tool, ".venv", "bin"), { recursive: true });
  writeFileSync(join(tool, ".venv", "bin", "python"), "");
}
const mac = lipsyncAvailableOn();

describe("lipsync step (fake runner)", () => {
  test("only Apple silicon is available", () => {
    expect(lipsyncAvailableOn("darwin", "arm64")).toBe(true); expect(lipsyncAvailableOn("linux", "x64")).toBe(false); expect(lipsyncAvailableOn("darwin", "x64")).toBe(false);
  });
  test("the tool gets the Stack ffmpeg folder first on its PATH", () => {
    expect(lipsyncEnv("/stack/ffmpeg").PATH!.split(":")[0]).toBe("/stack/ffmpeg"); expect(lipsyncEnv().PATH).toContain("/opt/homebrew/bin");
  });
  test("command line: the closed-mouth reference by default, a start when given", () => {
    const base = ["zsh", join(root, "fast-lipsync", "lipsync.sh"), "/a.mp4", "/v.wav", "/o.mp4"];
    expect(lipsyncArgs({ footage: "/a.mp4", voice: "/v.wav", out: "/o.mp4" })).toEqual([...base, "--ref", "same"]);
    expect(lipsyncArgs({ footage: "/a.mp4", voice: "/v.wav", out: "/o.mp4", ref: "open", start: 1.5 })).toEqual([...base, "--ref", "open", "--start", "1.5"]);
  });
  test.skipIf(!mac)("not installed says to install it", async () => {
    expect(await lipsync({ footage: "/a.mp4", voice: "/v.wav", out: "/o.mp4" })).toEqual({ ok: false, code: "environment_missing", line: "The lip-sync tool is not installed yet. Install it from the AI and models page, then try again." });
  });
  test.skipIf(!mac)("success needs the output file and reports its length", async () => {
    installed(); const out = join(root, "o.mp4");
    __setLipsyncRunnerForTests(async () => { writeFileSync(out, "x"); return { code: 0, stdout: "", stderr: "" }; });
    expect(await lipsync({ footage: "/a.mp4", voice: "/v.wav", out })).toEqual({ ok: true, out, seconds: 6.5 });
  });
  test.skipIf(!mac)("a failing run or a missing output gives one plain line", async () => {
    installed();
    __setLipsyncRunnerForTests(async () => ({ code: 1, stdout: "Traceback", stderr: "boom" }));
    expect(await lipsync({ footage: "/a.mp4", voice: "/v.wav", out: join(root, "none.mp4") })).toEqual({ ok: false, line: "The lip sync could not finish. Try a shorter clip." });
    __setLipsyncRunnerForTests(async () => ({ code: 0, stdout: "", stderr: "" }));
    expect((await lipsync({ footage: "/a.mp4", voice: "/v.wav", out: join(root, "none.mp4") })).ok).toBe(false);
  });
  test.skipIf(!mac)("a cancelled run says so", async () => {
    installed(); const c = new AbortController();
    __setLipsyncRunnerForTests(async () => { c.abort(); return { code: 143, stdout: "", stderr: "" }; });
    const r = await lipsync({ footage: "/a.mp4", voice: "/v.wav", out: join(root, "o.mp4"), signal: c.signal }); expect(r.ok).toBe(false); if (!r.ok) expect(r.code).toBe("cancelled");
  });
  test.skipIf(!mac)("install: clone, pinned checkout, our patch, then setup with a clean venv", async () => {
    const seen: Array<{ command: string[]; clean: string | undefined }> = []; const phases: string[] = [];
    __setLipsyncRunnerForTests(async (command, env) => { seen.push({ command, clean: env.UV_VENV_CLEAR }); return { code: 0, stdout: "", stderr: "" }; });
    expect(await installLipsync((p) => phases.push(p))).toEqual({ ok: true });
    expect(phases).toEqual(["clone", "checkout", "patch", "setup"]);
    expect(seen.map((s) => s.command[0] === "git" ? s.command[s.command[1] === "-C" ? 3 : 1] : s.command[0])).toEqual(["clone", "checkout", "apply", "zsh"]);
    expect(seen[1]!.command).toContain(FAST_LIPSYNC_COMMIT); expect(seen[3]!.clean).toBe("1");
  });
  test.skipIf(!mac)("install failure gives one plain line", async () => {
    __setLipsyncRunnerForTests(async () => ({ code: 128, stdout: "", stderr: "fatal" }));
    expect(await installLipsync()).toEqual({ ok: false, line: "The lip-sync tool could not be installed. Check the internet connection and disk space, then try again." });
  });
  test("the patch keeps our mouth blend: wide oval, wide feather, full colour match", async () => {
    const text = await Bun.file(join(import.meta.dir, "../src/video/fast-lipsync.patch")).text();
    expect(text).toContain("COLOR_MATCH = 1.0"); expect(text).toContain("w * 1.1"); expect(text).toContain("w * 0.5");
  });
});

describe("lipsync length probe", () => {
  test.skipIf(!mac)("a missing ffprobe never fails a finished pass", async () => {
    installed(); const out = join(root, "o.mp4");
    __setLipsyncProbeForTests(null);
    __setLipsyncRunnerForTests(async (command) => { if (command[0] === "zsh") { writeFileSync(out, "x"); return { code: 0, stdout: "", stderr: "" }; } throw new Error("spawn ffprobe ENOENT"); });
    const result = await lipsync({ footage: "/a.mp4", voice: "/v.wav", out, toolsDir: "/nowhere" });
    expect(result).toEqual({ ok: true, out, seconds: 0 });
  });
});
