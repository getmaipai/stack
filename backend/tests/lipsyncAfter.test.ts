import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "@/media/run";
import { pcmWav } from "@/video/clipVoice";
import { lipsyncDelivered } from "@/video/lipsyncAfter";

let dir = "", video = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lipsync-after-")); video = join(dir, "video.mp4"); writeFileSync(video, "original"); });

function probeJson(opts: { audio: boolean; seconds: number; w?: number }) {
  return JSON.stringify({ streams: [{ index: 0, codec_type: "video", codec_name: "h264", width: opts.w ?? 1024, height: 576, avg_frame_rate: "24/1" }, ...(opts.audio ? [{ index: 1, codec_type: "audio", codec_name: "aac", channels: 1, sample_rate: 48000 }] : [])], format: { duration: String(opts.seconds), format_name: "mov" } });
}
/** One second of a steady voiced tone at `hz`, as a 16 kHz WAV: what the clip's own voice track decodes to. */
function toneWav(hz: number): Uint8Array {
  const pcm = new Uint8Array(16_000 * 2), view = new DataView(pcm.buffer);
  for (let i = 0; i < 16_000; i++) view.setInt16(i * 2, Math.round(Math.sin((2 * Math.PI * hz * i) / 16_000) * 12_000), true);
  return pcmWav(pcm, 16_000);
}
/** A fake ffmpeg/ffprobe: ffprobe answers per file name; ffmpeg writes its last argument (a real tone for the clip's extracted voice, so it can be decoded). */
function fakeRun(answers: Record<string, string | string[]>, hz = 210): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (argv) => {
    calls.push(argv);
    if (argv[0] === "ffprobe") { const name = argv[argv.length - 1]!.split("/").pop()!; const answer = answers[name]; const text = Array.isArray(answer) ? (answer.length > 1 ? answer.shift()! : answer[0]!) : answer; return { code: 0, stdout: text ?? "{}", stderr: "", aborted: false }; }
    const out = argv[argv.length - 1]!; writeFileSync(out, out.endsWith("lipsync-voice.wav") ? toneWav(hz) : "made"); return { code: 0, stdout: "", stderr: "", aborted: false };
  };
  return { run, calls };
}
const ok = (text: string) => async (i: { out: string }) => { writeFileSync(i.out, text); return { ok: true as const, out: i.out, seconds: 5 }; };
const base = (run: Runner) => ({ video, workDir: dir, ffmpeg: "ffmpeg", ffprobe: "ffprobe", run });

describe("lipsyncDelivered", () => {
  test("mouth always: a clip with a voice is replaced by the mouth-matched copy, at its own frame rate and with its own sound", async () => {
    const { run, calls } = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 5.05 }) });
    const result = await lipsyncDelivered({ ...base(run), mouth: "always", lipsync: ok("synced") });
    expect(result).toEqual({ applied: true, code: "applied" });
    expect(readFileSync(video, "utf8")).toBe("made");
    // The tool's copy of the voice is 16 kHz mono; the finished clip carries the delivered clip's own sound, copied untouched.
    const mux = calls.find((c) => c.includes("fps=24"))!; const inputs = mux.flatMap((arg, i) => arg === "-i" ? [mux[i + 1]!] : []);
    expect(inputs).toEqual([join(dir, "lipsync-raw.mp4"), video]);
    expect(mux.join(" ")).toContain("-map 0:v:0 -map 1:a:0"); expect(mux.join(" ")).toContain("-c:a copy");
    expect(existsSync(join(dir, "lipsync-raw.mp4"))).toBe(false); expect(existsSync(join(dir, "lipsync-voice.wav"))).toBe(false);
  });
  test("by default a clip with no clean voice keeps its picture: the model's own mouth already follows its voice", async () => {
    const { run } = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }) }); let called = false;
    const result = await lipsyncDelivered({ ...base(run), lipsync: async () => { called = true; return { ok: false, line: "x" }; } });
    expect(result).toEqual({ applied: false, code: "mouth_kept" }); expect(called).toBe(false); expect(readFileSync(video, "utf8")).toBe("original");
  });
  test("a silent clip is left alone and the tool is never called", async () => {
    const { run } = fakeRun({ "video.mp4": probeJson({ audio: false, seconds: 5 }) }); let called = false;
    const result = await lipsyncDelivered({ ...base(run), mouth: "always", lipsync: async () => { called = true; return { ok: false, line: "x" }; } });
    expect(result).toEqual({ applied: false, code: "no_voice" }); expect(called).toBe(false); expect(readFileSync(video, "utf8")).toBe("original");
  });
  test("a tool that is not installed, a failing one, or no face keeps the clip", async () => {
    const { run } = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }) });
    expect(await lipsyncDelivered({ ...base(run), mouth: "always", lipsync: async () => ({ ok: false, line: "n", code: "environment_missing" }) })).toEqual({ applied: false, code: "environment_missing" });
    expect(await lipsyncDelivered({ ...base(run), mouth: "always", lipsync: async () => { throw new Error("boom"); } })).toEqual({ applied: false, code: "failed" });
    expect(await lipsyncDelivered({ ...base(run), mouth: "always", lipsync: async () => ({ ok: false, line: "n", code: "no_face" }) })).toEqual({ applied: false, code: "no_face" });
    expect(readFileSync(video, "utf8")).toBe("original");
  });
  test("a result with another size or length is refused", async () => {
    const wrongSize = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 5, w: 640 }) });
    expect(await lipsyncDelivered({ ...base(wrongSize.run), mouth: "always", lipsync: ok("s") })).toEqual({ applied: false, code: "mismatch" });
    const wrongLength = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 5 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 7 }) });
    expect((await lipsyncDelivered({ ...base(wrongLength.run), mouth: "always", lipsync: ok("s") })).code).toBe("mismatch");
    expect(readFileSync(video, "utf8")).toBe("original");
  });

  describe("with a clean voice", () => {
    const voiceFile = () => { const file = join(dir, "clean.wav"); writeFileSync(file, "voice"); return file; };
    const fitted = (aligned: boolean) => async (i: { out: string }) => { writeFileSync(i.out, "fitted"); return { ok: true as const, aligned, pieces: 2 }; };
    const probes = () => ({ "video.mp4": probeJson({ audio: true, seconds: 10 }), "lipsync-swapped.mp4": probeJson({ audio: true, seconds: 10 }), "lipsync-final.mp4": probeJson({ audio: true, seconds: 10 }) });
    test("a recording paced to the clip's own words replaces the model's voice and the picture is copied untouched: no mouth pass", async () => {
      const { run, calls } = fakeRun(probes()); let fitInput: Record<string, unknown> = {}, called = false;
      const result = await lipsyncDelivered({ ...base(run), voiceFile: voiceFile(), fit: async (i) => { fitInput = i as unknown as Record<string, unknown>; return fitted(true)(i); }, lipsync: async () => { called = true; return { ok: false, line: "x" }; } });
      expect(result).toEqual({ applied: false, voiceSwapped: true, voiceAligned: true, code: "mouth_kept" });
      expect(fitInput).toMatchObject({ recording: join(dir, "clean.wav"), clip: video, clipHasSound: true, clipSeconds: 10 });
      const mux = calls.find((c) => c.includes("-c:v"))!.join(" ");
      expect(mux).toContain(`-i ${video} -i ${join(dir, "lipsync-clean.wav")} -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac -b:a 256k -ar 48000 -ac 2`);
      expect(called).toBe(false); expect(readFileSync(video, "utf8")).toBe("made");
      for (const name of ["lipsync-clean.wav", "lipsync-swapped.mp4", "lipsync-voice.wav"]) expect(existsSync(join(dir, name))).toBe(false);
    });
    test("a recording that could not be paced to the clip's words is still laid in, and then the mouth follows it", async () => {
      const { run } = fakeRun(probes()); let heard = "";
      const result = await lipsyncDelivered({ ...base(run), voiceFile: voiceFile(), fit: fitted(false), lipsync: async (i) => { heard = readFileSync(video, "utf8"); writeFileSync(i.out, "synced"); return { ok: true as const, out: i.out, seconds: 10 }; } });
      expect(result).toEqual({ applied: true, voiceSwapped: true, code: "applied" });
      expect(heard).toBe("made");
    });
    test("the clean voice stays when the mouth pass cannot run, and mouth never skips the pass", async () => {
      const first = fakeRun(probes());
      expect(await lipsyncDelivered({ ...base(first.run), voiceFile: voiceFile(), fit: fitted(false), lipsync: async () => ({ ok: false, line: "n", code: "environment_missing" }) })).toEqual({ applied: false, voiceSwapped: true, code: "environment_missing" });
      expect(readFileSync(video, "utf8")).toBe("made");
      const second = fakeRun(probes()); let called = false;
      expect(await lipsyncDelivered({ ...base(second.run), voiceFile: voiceFile(), mouth: "never", fit: fitted(false), lipsync: async () => { called = true; return { ok: false, line: "x" }; } })).toEqual({ applied: false, voiceSwapped: true, code: "mouth_kept" });
      expect(called).toBe(false);
    });
    test("a clip with no sound of its own gets the recording", async () => {
      const { run } = fakeRun({ "video.mp4": probeJson({ audio: false, seconds: 5 }), "lipsync-swapped.mp4": probeJson({ audio: true, seconds: 5 }) }); let hasSound: unknown;
      const result = await lipsyncDelivered({ ...base(run), voiceFile: voiceFile(), mouth: "never", fit: async (i) => { hasSound = i.clipHasSound; return fitted(false)(i); } });
      expect(result).toEqual({ applied: false, voiceSwapped: true, code: "mouth_kept" }); expect(hasSound).toBe(false);
    });
    test("a recording that cannot be fitted, or a result of another length, leaves the clip as it was", async () => {
      const first = fakeRun(probes());
      expect(await lipsyncDelivered({ ...base(first.run), voiceFile: voiceFile(), fit: async () => ({ ok: false }) })).toEqual({ applied: false, code: "mouth_kept" });
      const second = fakeRun({ "video.mp4": probeJson({ audio: true, seconds: 10 }), "lipsync-swapped.mp4": probeJson({ audio: true, seconds: 6 }) });
      expect(await lipsyncDelivered({ ...base(second.run), voiceFile: voiceFile(), fit: fitted(true) })).toEqual({ applied: false, code: "mouth_kept" });
      expect(readFileSync(video, "utf8")).toBe("original");
    });
    test("spoken lines: the Stack speaks them in the starter voice that suits the pitch of the clip's own voice, then lays them in", async () => {
      for (const [hz, voice] of [[210, "starter-clear-even-us"], [110, "starter-easygoing-us"]] as const) {
        writeFileSync(video, "original");
        const { run } = fakeRun(probes(), hz); let pitch: number | null = null, lines: readonly string[] = [], recording = "";
        const result = await lipsyncDelivered({ ...base(run), spokenLines: ["Good morning.", "Let us begin."],
          speak: async (i) => { pitch = i.pitchHz; lines = i.lines; writeFileSync(i.out, "spoken"); return { ok: true, voice: pitch !== null && pitch < 165 ? "starter-easygoing-us" : "starter-clear-even-us", sentences: 2 }; },
          fit: async (i) => { recording = i.recording; return fitted(true)(i); } });
        expect(result).toEqual({ applied: false, voiceSwapped: true, voiceAligned: true, voice, code: "mouth_kept" });
        expect(Math.abs(pitch! - hz)).toBeLessThan(6); expect(lines).toEqual(["Good morning.", "Let us begin."]); expect(recording).toBe(join(dir, "lipsync-spoken.wav"));
        expect(existsSync(join(dir, "lipsync-spoken.wav"))).toBe(false);
      }
    });
    test("spoken lines with no voice engine, or in a clip with no sound, leave the clip's own voice", async () => {
      const first = fakeRun(probes()); let fits = 0;
      expect(await lipsyncDelivered({ ...base(first.run), spokenLines: ["Hello."], speak: async () => ({ ok: false, code: "no_voice_engine" }), fit: async (i) => { fits++; return fitted(true)(i); } })).toEqual({ applied: false, code: "mouth_kept" });
      const second = fakeRun({ "video.mp4": probeJson({ audio: false, seconds: 5 }) }); let spoke = false;
      expect(await lipsyncDelivered({ ...base(second.run), spokenLines: ["Hello."], speak: async () => { spoke = true; return { ok: false, code: "failed" }; } })).toEqual({ applied: false, code: "no_voice" });
      expect(fits).toBe(0); expect(spoke).toBe(false); expect(readFileSync(video, "utf8")).toBe("original");
    });
  });
});
