import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "@/media/run";
import { lipsyncDelivered } from "@/video/lipsyncAfter";

let dir = "", video = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lipsync-after-")); video = join(dir, "video.mp4"); writeFileSync(video, "original"); });

function probeJson(opts: { audio: boolean; seconds: number; w?: number }) {
  return JSON.stringify({ streams: [{ index: 0, codec_type: "video", codec_name: "h264", width: opts.w ?? 1024, height: 576, avg_frame_rate: "24/1" }, ...(opts.audio ? [{ index: 1, codec_type: "audio", codec_name: "aac", channels: 1, sample_rate: 48000 }] : [])], format: { duration: String(opts.seconds), format_name: "mov" } });
}
/** A fake ffmpeg/ffprobe: ffprobe answers per file name; ffmpeg writes its last argument. */
function fakeRun(answers: Record<string, string | string[]>): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (argv) => {
    calls.push(argv);
    if (argv[0] === "ffprobe") { const name = argv[argv.length - 1]!.split("/").pop()!; const answer = answers[name]; const text = Array.isArray(answer) ? (answer.length > 1 ? answer.shift()! : answer[0]!) : answer; return { code: 0, stdout: text ?? "{}", stderr: "", aborted: false }; }
    writeFileSync(argv[argv.length - 1]!, "made"); return { code: 0, stdout: "", stderr: "", aborted: false };
  };
  return { run, calls };
}
const ok = (text: string) => async (i: { out: string }) => { writeFileSync(i.out, text); return { ok: true as const, out: i.out, seconds: 5 }; };

describe("lipsyncDelivered", () => {
  test("a clip with a voice is replaced by the mouth-matched copy, at its own frame rate", async () => {
    const { run, calls } = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 5.05 }) });
    const result = await lipsyncDelivered({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run, lipsync: ok("synced") });
    expect(result).toEqual({ applied: true, code: "applied" });
    expect(readFileSync(video, "utf8")).toBe("made");
    expect(calls.some((c) => c.includes("fps=24"))).toBe(true);
    // The tool's copy of the voice is 16 kHz mono; the finished clip carries the delivered clip's own sound, copied untouched.
    const mux = calls.find((c) => c.includes("fps=24"))!; const inputs = mux.flatMap((arg, i) => arg === "-i" ? [mux[i + 1]!] : []);
    expect(inputs).toEqual([join(dir, "lipsync-raw.mp4"), video]);
    expect(mux.join(" ")).toContain("-map 0:v:0 -map 1:a:0"); expect(mux.join(" ")).toContain("-c:a copy"); expect(mux).not.toContain("192k");
    expect(existsSync(join(dir, "lipsync-raw.mp4"))).toBe(false); expect(existsSync(join(dir, "lipsync-voice.wav"))).toBe(false);
  });
  test("a silent clip is left alone and the tool is never called", async () => {
    const { run } = fakeRun({ "video.mp4": probeJson({ audio: false, seconds: 5 }) }); let called = false;
    const result = await lipsyncDelivered({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run, lipsync: async () => { called = true; return { ok: false, line: "x" }; } });
    expect(result).toEqual({ applied: false, code: "no_voice" }); expect(called).toBe(false); expect(readFileSync(video, "utf8")).toBe("original");
  });
  test("a tool that is not installed, or a failing one, keeps the clip", async () => {
    const { run } = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }) });
    expect(await lipsyncDelivered({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run, lipsync: async () => ({ ok: false, line: "n", code: "environment_missing" }) })).toEqual({ applied: false, code: "environment_missing" });
    expect(await lipsyncDelivered({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run, lipsync: async () => { throw new Error("boom"); } })).toEqual({ applied: false, code: "failed" });
    expect(await lipsyncDelivered({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run, lipsync: async () => ({ ok: false, line: "n", code: "no_face" }) })).toEqual({ applied: false, code: "no_face" });
    expect(readFileSync(video, "utf8")).toBe("original");
  });
  test("a result with another size or length is refused", async () => {
    const wrongSize = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 5, w: 640 }) });
    expect(await lipsyncDelivered({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run: wrongSize.run, lipsync: ok("s") })).toEqual({ applied: false, code: "mismatch" });
    const wrongLength = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 7 }) });
    expect((await lipsyncDelivered({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run: wrongLength.run, lipsync: ok("s") })).code).toBe("mismatch");
    expect(readFileSync(video, "utf8")).toBe("original");
  });

  describe("with a clean voice file", () => {
    const voiceFile = () => { const file = join(dir, "clean.wav"); writeFileSync(file, "voice"); return file; };
    const args = (run: Runner, lipsync: Parameters<typeof lipsyncDelivered>[0]["lipsync"]) => ({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run, voiceFile: voiceFile(), lipsync });
    test("the clean voice replaces the model's, fitted to the clip, and the mouth pass follows it", async () => {
      const { run, calls } = fakeRun({ "clean.wav": probeJson({ audio: true, seconds: 6.5 }), "video.mp4": [probeJson({ audio: true, seconds: 10 })], "lipsync-swapped.mp4": probeJson({ audio: true, seconds: 10 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 10 }) });
      let heard = "";
      const result = await lipsyncDelivered(args(run, async (i) => { heard = readFileSync(video, "utf8"); writeFileSync(i.out, "synced"); return { ok: true as const, out: i.out, seconds: 10 }; }));
      expect(result).toEqual({ applied: true, voiceSwapped: true, code: "applied" });
      const fit = calls.find((c) => c.includes("-af"))!; expect(fit[fit.indexOf("-af") + 1]).toBe("apad=whole_dur=10.000,atrim=0:10.000");
      expect(fit.join(" ")).toContain("-ar 48000"); expect(fit.join(" ")).toContain("-b:a 192k");
      expect(heard).toBe("made");
      expect(existsSync(join(dir, "lipsync-clean.m4a"))).toBe(false); expect(existsSync(join(dir, "lipsync-swapped.mp4"))).toBe(false);
    });
    test("a line longer than the clip is sped up by at most 1.25x, then cut", async () => {
      const { run, calls } = fakeRun({ "clean.wav": probeJson({ audio: true, seconds: 7 }), "video.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-swapped.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 5 }) });
      await lipsyncDelivered(args(run, ok("s")));
      const fit = calls.find((c) => c.includes("-af"))!; expect(fit[fit.indexOf("-af") + 1]).toBe("atempo=1.2500,apad=whole_dur=5.000,atrim=0:5.000");
    });
    test("the clean voice stays in the clip when the mouth pass cannot run, and a clip with no sound of its own gets it", async () => {
      const { run } = fakeRun({ "clean.wav": probeJson({ audio: true, seconds: 4 }), "video.mp4": [probeJson({ audio: false, seconds: 5 }), probeJson({ audio: true, seconds: 5 })], "lipsync-swapped.mp4": probeJson({ audio: true, seconds: 5 }) });
      const result = await lipsyncDelivered(args(run, async () => ({ ok: false, line: "n", code: "environment_missing" })));
      expect(result).toEqual({ applied: false, voiceSwapped: true, code: "environment_missing" });
      expect(readFileSync(video, "utf8")).toBe("made");
    });
    test("an unreadable voice file leaves the clip as it was", async () => {
      const { run } = fakeRun({ "clean.wav": probeJson({ audio: false, seconds: 0 }), "video.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 5 }) });
      const result = await lipsyncDelivered(args(run, ok("s")));
      expect(result.voiceSwapped).toBeUndefined();
    });
  });
});
