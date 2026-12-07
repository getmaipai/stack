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
function fakeRun(answers: Record<string, string>): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (argv) => {
    calls.push(argv);
    if (argv[0] === "ffprobe") { const name = argv[argv.length - 1]!.split("/").pop()!; return { code: 0, stdout: answers[name] ?? "{}", stderr: "", aborted: false }; }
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
});
