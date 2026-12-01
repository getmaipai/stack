import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPTURE_LOOK_PRESETS, captureLookArgs, editInputProblem, EditOp, type Clip } from "@/media/editOps";
import { normalizeProbe, probeFile } from "@/media/probe";
import { spawnRunner } from "@/media/run";

const makeClip = (width = 1280, height = 720, audio = true, fps = 24): Clip => ({ path: "/clip.mp4", probe: normalizeProbe({ format: { format_name: "mp4", duration: "2" }, streams: [{ index: 0, codec_type: "video", codec_name: "h264", width, height, avg_frame_rate: `${fps}/1`, r_frame_rate: `${fps}/1`, duration: "2" }, ...(audio ? [{ index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2, duration: "2" }] : [])] }, "/clip.mp4", 1) });
const base = { inputs: ["/clip.mp4"], output: { name: "out.mp4" } };
const vf = (args: string[]) => args[args.indexOf("-filter_complex") + 1] ?? args[args.indexOf("-vf") + 1] ?? "";

describe("media.edit capture_look", () => {
  test("six presets, each valid as an op and refused with the list when unknown", () => {
    expect([...CAPTURE_LOOK_PRESETS]).toEqual(["phone", "security_cam", "camcorder_tape", "broadcast", "cinema_film", "drawn_on_twos"]);
    for (const preset of CAPTURE_LOOK_PRESETS) expect(EditOp.safeParse({ op: "capture_look", preset }).success).toBe(true);
    expect(editInputProblem({ ...base, ops: [{ op: "capture_look", preset: "vhs" }] })).toMatch(/phone.*drawn_on_twos/);
    expect(editInputProblem({ ...base, ops: [{ op: "capture_look", preset: "phone" }] })).toBeNull();
  });
  test("frame rate and shape are fixed per preset", () => {
    const line = (preset: (typeof CAPTURE_LOOK_PRESETS)[number], fps = 24) => captureLookArgs("ffmpeg", makeClip(1280, 720, true, fps), "/o.mp4", { op: "capture_look", preset }, "/f.ttf").join(" ");
    expect(line("phone")).toContain("fps=30");
    expect(line("security_cam")).toContain("fps=15");
    expect(line("broadcast")).toContain("fps=30");
    expect(line("camcorder_tape")).toContain("crop=960:720");
    expect(line("drawn_on_twos", 24)).toContain("fps=12,fps=24");
    expect(line("cinema_film")).toContain("noise=");
  });
  test("security camera and tape burn real text; the others burn none", () => {
    const text = (preset: (typeof CAPTURE_LOOK_PRESETS)[number], extra: Record<string, unknown> = {}) => captureLookArgs("ffmpeg", makeClip(), "/o.mp4", { op: "capture_look", preset, ...extra } as never, "/f.ttf").join(" ");
    const cam = text("security_cam", { label: "FRONT DOOR", clock_start_s: 1_700_000_000 });
    expect(cam).toContain("drawtext="); expect(cam).toContain("FRONT DOOR"); expect(cam).toContain("1700000000"); expect(cam).toContain("%F %T");
    expect(text("camcorder_tape", { clock_start_s: 1_700_000_000 })).toContain("drawtext=");
    for (const p of ["phone", "broadcast", "cinema_film", "drawn_on_twos"] as const) expect(text(p)).not.toContain("drawtext=");
  });
  test("camera name is cleaned: no brand-like punctuation or filter characters get through", () => {
    const cam = captureLookArgs("ffmpeg", makeClip(), "/o.mp4", { op: "capture_look", preset: "security_cam", label: "Back: yard'; rm {x}" }, "/f.ttf").join(" ");
    expect(cam).not.toContain("rm {x}"); expect(cam).toContain("BACK YARD");
  });
  test("audio half: mic character where the device has one, copy for cinema, none without sound", () => {
    const args = (p: (typeof CAPTURE_LOOK_PRESETS)[number], audio = true) => captureLookArgs("ffmpeg", makeClip(1280, 720, audio), "/o.mp4", { op: "capture_look", preset: p }, "/f.ttf").join(" ");
    expect(args("phone")).toContain("highpass"); expect(args("security_cam")).toContain("lowpass");
    expect(args("cinema_film")).toContain("-c:a copy"); expect(args("drawn_on_twos")).toContain("-c:a copy");
    expect(args("phone", false)).not.toContain("-c:a"); expect(args("phone", false)).not.toContain("highpass");
  });
  test("a graph exists for every preset", () => { for (const p of CAPTURE_LOOK_PRESETS) expect(vf(captureLookArgs("ffmpeg", makeClip(), "/o.mp4", { op: "capture_look", preset: p }, "/f.ttf")).length).toBeGreaterThan(10); });
});

const pinned = "/usr/local/maipai-home/stack/data/engines/ffmpeg/v8.1.3-1";
const tool = (name: string) => [process.env[name === "ffmpeg" ? "STACK_MEDIA_FFMPEG" : "STACK_MEDIA_FFPROBE"], join(pinned, name), `/opt/homebrew/bin/${name}`].find((p) => p && existsSync(p)) ?? null;
const ffmpeg = tool("ffmpeg"); const ffprobe = tool("ffprobe");
const real = ffmpeg && ffprobe && existsSync(join(pinned, "ffmpeg")) ? test : test.skip;
real("real ffmpeg: each preset runs, sets frame rate and shape, keeps duration and sound", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "capture-look-")));
  try {
    const source = join(dir, "in.mp4");
    const made = await spawnRunner([ffmpeg!, "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=24:duration=2", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-shortest", "-pix_fmt", "yuv420p", source]);
    expect(made.code).toBe(0);
    const signal = new AbortController().signal; const original = await probeFile(spawnRunner, ffprobe!, source, signal);
    const font = ["/System/Library/Fonts/Supplemental/Arial.ttf", "/System/Library/Fonts/Helvetica.ttc"].find(existsSync)!;
    const want: Record<string, { fps: number; w: number }> = { phone: { fps: 30, w: 1280 }, security_cam: { fps: 15, w: 1280 }, camcorder_tape: { fps: 30, w: 960 }, broadcast: { fps: 30, w: 1280 }, cinema_film: { fps: 24, w: 1280 }, drawn_on_twos: { fps: 24, w: 1280 } };
    for (const preset of CAPTURE_LOOK_PRESETS) {
      const out = join(dir, `${preset}.mp4`);
      const r = await spawnRunner(captureLookArgs(ffmpeg!, { path: source, probe: original }, out, { op: "capture_look", preset, label: "Front door", clock_start_s: 1_700_000_000 } as never, font), { collectStderr: true } as never);
      expect(r.code).toBe(0);
      const info = await probeFile(spawnRunner, ffprobe!, out, signal);
      expect(info.width).toBe(want[preset]!.w); expect(info.height).toBe(720);
      expect(Math.round(info.streams.find((s) => s.type === "video")?.fps ?? 0)).toBe(want[preset]!.fps);
      expect(Math.abs((info.duration_s ?? 0) - 2)).toBeLessThan(0.25); expect(info.has_audio).toBe(true);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 120_000);
