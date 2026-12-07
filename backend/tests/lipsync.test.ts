import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAST_LIPSYNC_COMMIT, __setLipsyncProbeForTests, __setLipsyncRunnerForTests, installLipsync, lipsync, lipsyncArgs, lipsyncEnv, lipsyncAvailableOn } from "@/video/lipsync";

let root = "";
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "lipsync-")); process.env.LIPSYNC_ROOT_OVERRIDE = root; __setLipsyncProbeForTests(async () => 6.5); });
afterEach(() => { __setLipsyncRunnerForTests(null); delete process.env.LIPSYNC_ROOT_OVERRIDE; });
function installed() {
  const tool = join(root, "fast-lipsync");
  mkdirSync(join(tool, "models", "coreml", "musetalk_unet_b8.mlpackage"), { recursive: true }); mkdirSync(join(tool, ".venv", "bin"), { recursive: true });
  writeFileSync(join(tool, ".venv", "bin", "python"), ""); writeFileSync(join(root, "fast-lipsync.patch"), PATCH);
}
const PATCH = readFileSync(join(import.meta.dir, "../src/video/fast-lipsync.patch"), "utf8");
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
  test.skipIf(!mac)("each run gives the tool a footage name of its own and removes that name's cache (every delivered clip is called video.mp4)", async () => {
    installed(); const out = join(root, "o.mp4"), footage = join(root, "video.mp4"); writeFileSync(footage, "clip"); const names: string[] = [], caches: string[] = [];
    __setLipsyncRunnerForTests(async (command) => {
      const seen = command[2]!; names.push(seen); expect(readFileSync(seen, "utf8")).toBe("clip");
      const cache = join(root, "fast-lipsync", "cache", "avatar", seen.split("/").pop()!.replace(/\.mp4$/, "")); mkdirSync(cache, { recursive: true }); writeFileSync(join(cache, "boxes.npy"), "x"); caches.push(cache);
      writeFileSync(out, "x"); return { code: 0, stdout: "", stderr: "" };
    });
    expect((await lipsync({ footage, voice: "/v.wav", out })).ok).toBe(true); expect((await lipsync({ footage, voice: "/v.wav", out })).ok).toBe(true);
    expect(names).toHaveLength(2); expect(names[0]).not.toBe(names[1]); expect(names).not.toContain(footage);
    for (const name of names) expect(existsSync(name)).toBe(false);
    for (const cache of caches) expect(existsSync(cache)).toBe(false);
  });
  test.skipIf(!mac)("an installed tool with an older patch gets ours before the run, with no reinstall", async () => {
    installed(); writeFileSync(join(root, "fast-lipsync.patch"), "old patch"); const out = join(root, "o.mp4"); const seen: string[][] = [];
    __setLipsyncRunnerForTests(async (command) => { seen.push(command); writeFileSync(out, "x"); return { code: 0, stdout: "", stderr: "" }; });
    expect((await lipsync({ footage: "/a.mp4", voice: "/v.wav", out })).ok).toBe(true);
    expect(seen.map((c) => c[0] === "git" ? c[3] : c[0])).toEqual(["checkout", "apply", "zsh"]); expect(readFileSync(join(root, "fast-lipsync.patch"), "utf8")).toBe(PATCH);
    seen.length = 0; expect((await lipsync({ footage: "/a.mp4", voice: "/v.wav", out })).ok).toBe(true); expect(seen.map((c) => c[0])).toEqual(["zsh"]);
  });
  test.skipIf(!mac)("a patch that will not go on keeps the clip and is tried again next time", async () => {
    installed(); writeFileSync(join(root, "fast-lipsync.patch"), "old patch");
    __setLipsyncRunnerForTests(async (command) => ({ code: command[3] === "apply" ? 1 : 0, stdout: "", stderr: "" }));
    expect(await lipsync({ footage: "/a.mp4", voice: "/v.wav", out: join(root, "o.mp4") })).toEqual({ ok: false, line: "The lip sync could not finish. Try a shorter clip." });
    expect(readFileSync(join(root, "fast-lipsync.patch"), "utf8")).toBe("old patch");
  });
  test.skipIf(!mac)("no face, or a face too small, says so (the tool's exit code 3)", async () => {
    installed();
    __setLipsyncRunnerForTests(async () => ({ code: 3, stdout: "the face is under 40px wide", stderr: "" }));
    expect(await lipsync({ footage: "/a.mp4", voice: "/v.wav", out: join(root, "o.mp4") })).toEqual({ ok: false, code: "no_face", line: "No face large enough to match the lips was found, so the clip was kept as made. Try a closer shot of the speaker." });
  });
  test("the patch fixes the small-face mouth: no old-lip detail added back, the blend stays inside the face box, tiny faces are skipped", () => {
    expect(PATCH).toContain("big = gen.shape[1] > 256"); expect(PATCH).toContain("cv2.bitwise_and(mask, inside)"); expect(PATCH).toContain("MIN_FACE = 40"); expect(PATCH).toContain("sys.exit(L.NO_FACE_EXIT)");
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
