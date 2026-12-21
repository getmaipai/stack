// The words spoken in a voice's recording, for an engine that needs them when the request brought none. The recording is
// fetched from the household's own network, read by the speech-to-text role, and remembered in memory only, by its content.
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

/** The recording's words, or "" when they could not be read (the engine then says what it needs). `url` must already be
 * checked to be on the household's own network. */
export async function readClipWords(url: string, transcribe: (audioBase64: string) => Promise<string>, signal?: AbortSignal): Promise<string> {
  try {
    const bytes = await clipFetch(url, signal);
    const key = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const known = words.get(key);
    if (known) return known;
    const text = (await transcribe(Buffer.from(bytes).toString("base64"))).trim().slice(0, 1000);
    if (text) words.set(key, text);
    if (words.size > 64) words.delete(words.keys().next().value!);
    return text;
  } catch {
    return "";
  }
}
