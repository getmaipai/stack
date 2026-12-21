// The words spoken in a voice's recording, for an engine that needs them when the request brought none. The recording is
// fetched from the household's own network, read by the speech-to-text role, and remembered in memory only, by its content.
import { mediaDeps } from "@/media/jobs";
import { decodeWave } from "@/speech/audio";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "@/lib/fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLIP_LIMIT_BYTES = 30 * 1024 * 1024;
const words = new Map<string, string>();

type ClipFetch = (url: string, signal?: AbortSignal) => Promise<Uint8Array>;
const fetchClip: ClipFetch = async (url, signal) => {
  const response = await fetch(url, { redirect: "error", signal });
  if (!response.ok || Number(response.headers.get("content-length") ?? 0) > CLIP_LIMIT_BYTES) throw new Error("clip unavailable");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > CLIP_LIMIT_BYTES) throw new Error("clip too large");
  return bytes;
};
let clipFetch = fetchClip;
export function __setClipFetchForTests(fake: ClipFetch | null): void { clipFetch = fake ?? fetchClip; words.clear(); }

type Convert = (bytes: Uint8Array, signal?: AbortSignal) => Promise<Uint8Array>;
/** The recording as 16 kHz mono 16-bit WAV (MP3, FLAC, float or 24-bit WAV), for the recognizer. */
const convertWithFfmpeg: Convert = async (bytes, signal) => {
  const ffmpeg = await mediaDeps.toolbox.path("ffmpeg", () => {}, signal ?? new AbortController().signal);
  const dir = mkdtempSync(join(tmpdir(), "clip-words-"));
  try {
    writeFileSync(join(dir, "clip"), bytes);
    const child = Bun.spawn([ffmpeg, "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file", "-i", join(dir, "clip"), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav", join(dir, "clip.wav")], { stdout: "ignore", stderr: "ignore", signal, timeout: 60_000 });
    if ((await child.exited) !== 0) throw new Error("clip not converted");
    return new Uint8Array(readFileSync(join(dir, "clip.wav")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
let convert = convertWithFfmpeg;
export function __setClipConvertForTests(fake: Convert | null): void { convert = fake ?? convertWithFfmpeg; }

/** The bytes the recognizer can read: a plain 16-bit WAV as it is, anything else converted. */
async function readable(bytes: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  try { decodeWave(bytes); return bytes; } catch { return convert(bytes, signal); }
}

/** The recording's words, or "" when they could not be read (the engine then says what it needs). `url` must already be
 * checked to be on the household's own network. */
export async function readClipWords(url: string, transcribe: (audioBase64: string) => Promise<string>, signal?: AbortSignal): Promise<string> {
  try {
    const bytes = await clipFetch(url, signal);
    const key = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const known = words.get(key);
    if (known) return known;
    const text = (await transcribe(Buffer.from(await readable(bytes, signal)).toString("base64"))).trim().slice(0, 1000);
    if (text) words.set(key, text);
    if (words.size > 64) words.delete(words.keys().next().value!);
    return text;
  } catch {
    return "";
  }
}
