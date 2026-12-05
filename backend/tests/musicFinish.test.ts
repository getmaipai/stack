import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ffmpeg = Bun.which("ffmpeg");
const python = Bun.which("python3");

test.skipIf(!ffmpeg || !python)("the worker loudness finish lands a loud sine at target and an unconfigured pack still encodes as before", () => {
  const root = join(import.meta.dir, "../src/music");
  const dir = mkdtempSync(join(tmpdir(), "stack-music-finish-"));
  try {
    const input = join(dir, "sine.wav");
    const output = join(dir, "finished.m4a");
    const bytesOut = join(dir, "passthrough.m4a");
    const make = spawnSync(ffmpeg!, ["-nostdin", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=1000:duration=4:sample_rate=48000", "-filter:a", "volume=12dB", "-ac", "2", input]);
    expect(make.status).toBe(0);
    const script = [
      "import hashlib, json, os, sys",
      "sys.path.insert(0, sys.argv[1])",
      "from finish_audio import finish_encode",
      "def bg(args): return args",
      "args = [sys.argv[2], '-nostdin', '-loglevel', 'error', '-y', '-i', sys.argv[3], '-map_metadata', '-1', '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'aac', '-b:a', '256k', '-movflags', '+faststart']",
      "result = finish_encode(sys.argv[3], sys.argv[4], sys.argv[2], {'lufs': -14, 'true_peak_db': -1}, args, bg)",
      "passthrough = finish_encode(sys.argv[3], sys.argv[5], sys.argv[2], None, args, bg)",
      "print(json.dumps({'result': result, 'same': os.path.getsize(sys.argv[5]) > 0, 'passthrough': passthrough}))",
    ].join("\n");
    const run = spawnSync(python!, ["-I", "-c", script, root, ffmpeg!, input, output, bytesOut], { encoding: "utf8" });
    expect(run.status).toBe(0);
    const result = JSON.parse(run.stdout.trim()) as { result: { lufs: number; true_peak_db: number }; same: boolean; passthrough: null };
    expect(result.result.lufs).toBeGreaterThanOrEqual(-15);
    expect(result.result.lufs).toBeLessThanOrEqual(-13);
    expect(result.result.true_peak_db).toBeLessThanOrEqual(-1);
    expect(result.same).toBe(true);
    expect(result.passthrough).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
