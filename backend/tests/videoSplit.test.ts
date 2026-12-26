import { describe, expect, test } from "bun:test";
import { app } from "@/app";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ffmpeg = process.env.VIDEO_FFMPEG || "ffmpeg";

async function threeScenes(audio: boolean): Promise<Uint8Array> {
  const dir = mkdtempSync(join(tmpdir(), "video-split-"));
  const out = join(dir, "three.mp4");
  const args = ["-y", "-loglevel", "error"];
  for (const c of ["red", "green", "blue"]) args.push("-f", "lavfi", "-i", `color=c=${c}:s=160x120:d=2:r=10`);
  if (audio) args.push("-f", "lavfi", "-i", "sine=frequency=440:duration=6");
  args.push("-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]");
  if (audio) args.push("-map", "3:a", "-c:a", "aac");
  args.push("-pix_fmt", "yuv420p", out);
  const proc = Bun.spawn([ffmpeg, ...args]);
  expect(await proc.exited).toBe(0);
  const bytes = new Uint8Array(readFileSync(out));
  rmSync(dir, { recursive: true, force: true });
  return bytes;
}

const post = (bytes: Uint8Array) => {
  const form = new FormData();
  form.set("video", new File([bytes], "a.mp4", { type: "video/mp4" }));
  return app.request("/v1/video/split", { method: "POST", body: form });
};

describe("POST /v1/video/split", () => {
  test("a three scene video returns three frames and one sound track", async () => {
    const response = await post(await threeScenes(true));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { frames: { at_ms: number; jpeg_b64: string }[]; audio_wav_b64: string | null; duration_ms: number };
    expect(body.frames.length).toBe(3);
    expect(body.frames.map((f) => Math.round(f.at_ms / 1000))).toEqual([0, 2, 4]);
    expect(Buffer.from(body.frames[0]!.jpeg_b64, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
    expect(Buffer.from(body.audio_wav_b64!, "base64").subarray(0, 4).toString()).toBe("RIFF");
    expect(Math.round(body.duration_ms / 1000)).toBe(6);
  }, 60000);

  test("a video with no sound returns no track", async () => {
    const body = (await (await post(await threeScenes(false))).json()) as { audio_wav_b64: string | null };
    expect(body.audio_wav_b64).toBeNull();
  }, 60000);

  test("a file that is not a video says so", async () => {
    const response = await post(new TextEncoder().encode("hello"));
    expect(response.status).toBe(415);
    expect(((await response.json()) as { error: string }).error).toContain("video");
  });

  test("a playlist that points at another file is refused, not followed", async () => {
    const response = await post(new TextEncoder().encode("#EXTM3U\n#EXTINF:1,\nfile:///etc/hosts\n"));
    expect(response.status).toBe(415);
  });

  test("a signal that is already aborted stops the split instead of running ffmpeg to the end", async () => {
    const { splitVideo } = await import("@/lib/videoSplit");
    const bytes = await threeScenes(true);
    const stop = new AbortController();
    stop.abort();
    await expect(splitVideo(bytes, stop.signal)).rejects.toThrow();
  }, 60000);
});
