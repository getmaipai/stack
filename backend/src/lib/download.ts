import { createWriteStream, existsSync, statSync, unlinkSync } from "@/lib/fs";
import { mkdirSync, renameSync } from "@/lib/fs";
import { basename, dirname } from "node:path";
import { readdirSync } from "@/lib/fs";
import { modelsDir } from "@/lib/paths";
import { connectedModelRoots } from "@/lib/disks";
import { sha256OfFile } from "@/lib/fileHash";
import { egressFetch } from "@/egress/door";
import { withTimeout } from "@maipai/core/src/withTimeout";

export { sha256OfFile } from "@/lib/fileHash";

/** Removes abandoned model download pieces and leaves every other file alone. */
export function sweepPartialDownloads(now = Date.now()): number {
  const cutoff = now - 7 * 24 * 3600_000;
  let removed = 0;
  const visit = (dir: string): void => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && (entry.name.endsWith(".part") || /\.partial-[^/]+$/.test(entry.name))) {
        try { if (statSync(path).mtimeMs < cutoff) { unlinkSync(path); removed++; } } catch { /* It was already removed. */ }
      }
    }
  };
  visit(modelsDir);
  // Added drives are scanned only when mounted; no path outside a managed model root is visited.
  for (const root of connectedModelRoots()) visit(root);
  return removed;
}

// The declared `downloadCapMbps` setting, pushed here by settings.ts when
// it changes, so this module reads no configuration of its own.
let defaultCapMbps = 0;
export function setDownloadCapMbps(mbps: number): void { defaultCapMbps = Number.isFinite(mbps) && mbps > 0 ? mbps : 0; }

// The model host and the Hugging Face login (`stack.updates.hf_token`,
// falling back to the voice cloning token), pushed here by settings.ts the
// same way. The token is never logged and never appears in an error message.
let modelHost = "https://huggingface.co";
let hfToken = "";
export function setDownloadHfAuth(host: string, token: string): void {
  modelHost = host.trim();
  hfToken = token.trim();
}

/** Whether a URL points at the configured model host, where the login may be sent. */
function onModelHost(url: string): boolean {
  try { return new URL(url).host === new URL(modelHost).host; } catch { return false; }
}

/** The names this computer answers on; a loopback server is a local test or mirror. */
const LOOPBACK_HOSTS = ["127.0.0.1", "[::1]", "::1", "localhost"];
function onLoopback(url: string): boolean {
  try { return LOOPBACK_HOSTS.includes(new URL(url).hostname); } catch { return false; }
}

/** The host of a URL, or a neutral word when the URL does not parse. An error names the
 * host and never the full address, so no path or query reaches the screen. */
function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return "the file server"; }
}

/** Fetches a model file through the egress door, adding `Authorization: Bearer <token>`
 * when the URL is on the configured model host and the caller set no Authorization
 * header. The door follows redirects itself and drops the header on a hop to another
 * host (the file CDN), so it needs no manual redirect loop here.
 * `allowPrivate` opens the home-network and loopback cases the guard would otherwise
 * refuse: a model mirror on the local network, and the loopback servers the tests use. */
export async function fetchModelFile(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  purpose = "model.download",
  egress?: string,
): Promise<Response> {
  const send = { ...headers };
  const guarded = hfToken !== "" && onModelHost(url) && !Object.keys(send).some((name) => name.toLowerCase() === "authorization");
  if (guarded) send.Authorization = `Bearer ${hfToken}`;
  const allowPrivate = onModelHost(url) || onLoopback(url);
  const host = hostOf(url);
  return await withTimeout(
    egressFetch(purpose, url, { headers: send, ...(signal === undefined ? {} : { signal }), ...(egress === undefined ? {} : { egress }), allowPrivate }),
    CONNECT_TIMEOUT_MS,
    () => new Error(`No response from ${host} for ${CONNECT_TIMEOUT_MS / 1000} s. Check the network and try again.`),
  );
}

/**
 * The SHA-256 of an LFS file at a pinned revision, read from the Hub API tree listing (`lfs.oid`), which an authorised token sees unmasked.
 * Needed because the CDN answer that carries the bytes has no `X-Linked-Etag` once the redirect is followed. Null when the URL is not a
 * Hub resolve URL, the file has no LFS entry, or the answer holds no valid digest. A 401 or 403 is a gate refusal and throws GatedDownloadError.
 */
export async function hubLfsOid(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
  purpose?: string,
  egress?: string,
  fetcher: typeof fetchModelFile = fetchModelFile,
): Promise<string | null> {
  const match = /^https:\/\/huggingface\.co\/([^/]+\/[^/]+)\/resolve\/([^/]+)\/(.+)$/.exec(url);
  if (!match) return null;
  const repo = match[1]!;
  const revision = match[2]!;
  const filePath = match[3]!;
  const dir = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : "";
  const listing = `https://huggingface.co/api/models/${repo}/tree/${revision}${dir ? `/${dir.split("/").map(encodeURIComponent).join("/")}` : ""}`;
  const res = await fetcher(listing, headers, signal, purpose, egress);
  if (res.status === 401 || res.status === 403) throw new GatedDownloadError(hostOf(url), res.status, hfToken !== "");
  if (!res.ok) return null;
  const entries = await res.json().catch(() => null) as Array<{ path?: string; lfs?: { oid?: string } }> | null;
  const oid = Array.isArray(entries) ? entries.find((entry) => entry.path === filePath)?.lfs?.oid?.toLowerCase() : undefined;
  return oid && /^[a-f0-9]{64}$/.test(oid) ? oid : null;
}

export interface DownloadProgress {
  completedBytes: number;
  totalBytes: number;
  status: string;
  bytesPerSecond?: number;
  itemId?: string;
  itemLabel?: string;
  itemCompletedBytes?: number;
  itemTotalBytes?: number;
  itemState?: "queued" | "running" | "paused" | "stalled" | "verifying" | "failed" | "done";
}

export interface DownloadOptions {
  expectedSha256?: string;
  /** Verify against the SHA-256 LFS ETag on the authenticated HF response. */
  expectedSha256FromHfEtag?: boolean;
  expectedBytes?: number;
  onProgress?: (progress: DownloadProgress) => void;
  signal?: AbortSignal;
  downloadCapMbps?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Request headers (a token for a gated file); never logged, never kept. */
  headers?: Record<string, string>;
  /** The egress purpose for the door; default `model.download`. */
  purpose?: string;
  /** The route this download must use: a route name, a route id, or `direct`. */
  egress?: string;
}

async function throttle(bytes: number, capMbps: number | undefined, startedAt: number, now: () => number, sleep: (ms: number) => Promise<void>): Promise<void> {
  if (!capMbps || capMbps <= 0) return;
  const expectedMs = bytes / (capMbps * 125); // Mbps to bytes per millisecond.
  const wait = expectedMs - (now() - startedAt);
  if (wait > 0) await sleep(wait);
}

const STREAM_IDLE_TIMEOUT_MS = 90_000;
const CONNECT_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 6;

export class DownloadVerificationError extends Error {}

/** The model host answered 401 or 403: the file is gated and needs a (new) access token. The message is the sentence a person reads; it never holds the token or the address. */
export class GatedDownloadError extends Error {
  constructor(readonly host: string, readonly status: number, readonly hadToken: boolean) {
    const site = /(^|\.)huggingface\.co$/.test(host) ? "Hugging Face" : host;
    super(hadToken
      ? `${site} did not accept the saved access token for this model. Check that the token may read it and that you accepted the model's terms on ${site}, or paste a different token.`
      : `This model is gated on ${site}. Paste a ${site} access token to download it.`);
  }
}

function fail(partPath: string, reason: string): never {
  try {
    unlinkSync(partPath);
  } catch {
    // Already gone.
  }
  throw new DownloadVerificationError(`Download failed (${reason}), the partial file was removed`);
}

async function downloadOnce(url: string, destPath: string, opts: DownloadOptions): Promise<void> {
  mkdirSync(dirname(destPath), { recursive: true });
  const partPath = `${destPath}.part`;
  const startAt = existsSync(partPath) ? statSync(partPath).size : 0;
  const headers: Record<string, string> = { ...opts.headers, ...(startAt > 0 ? { Range: `bytes=${startAt}-` } : {}) };
  const res = await fetchModelFile(url, headers, opts.signal, opts.purpose, opts.egress);
  if ((res.status === 401 || res.status === 403) && onModelHost(url)) throw new GatedDownloadError(hostOf(url), res.status, hfToken !== "");
  if (res.status === 416 && startAt > 0) {
    // The saved part is already the whole file (or longer than it): drop it and fetch fresh instead of retrying the same Range.
    await res.body?.cancel().catch(() => {});
    unlinkSync(partPath);
    return downloadOnce(url, destPath, opts);
  }
  if (!res.ok && res.status !== 206) throw new Error(`GET ${url} returned ${res.status}`);
  if (startAt > 0 && res.status !== 206) {
    unlinkSync(partPath);
    return downloadOnce(url, destPath, opts);
  }
  if (!res.body) throw new Error(`GET ${url} returned no body`);

  let etag = (res.headers.get("x-linked-etag") ?? "").replace(/^"|"$/g, "").toLowerCase();
  // The redirect to the file CDN drops X-Linked-Etag: read the file's LFS digest at the pinned revision from the Hub API instead. The check is never skipped.
  if (opts.expectedSha256FromHfEtag && !/^[a-f0-9]{64}$/.test(etag)) {
    etag = (await hubLfsOid(url, opts.headers ?? {}, opts.signal, opts.purpose, opts.egress).catch((error: unknown) => { if (error instanceof GatedDownloadError) throw error; return null; })) ?? "";
  }
  const expectedSha256 = opts.expectedSha256FromHfEtag ? etag : opts.expectedSha256?.toLowerCase();
  if (!expectedSha256 || !/^[a-f0-9]{64}$/.test(expectedSha256)) fail(partPath, "the server did not provide a valid SHA-256 LFS ETag");

  const contentLength = Number(res.headers.get("content-length") ?? 0);
  const totalBytes = opts.expectedBytes ?? (startAt > 0 ? startAt + contentLength : contentLength);
  const out = createWriteStream(partPath, { flags: startAt > 0 ? "a" : "w" });
  const reader = res.body.getReader();
  let completedBytes = startAt;
  const startedAt = (opts.now ?? Date.now)();
  let smoothedBytesPerSecond = 0;
  const itemId = basename(destPath);
  const itemLabel = itemId;
  try {
    while (true) {
      const step = await withTimeout(reader.read(), STREAM_IDLE_TIMEOUT_MS, () => new Error(`stalled: no data for ${STREAM_IDLE_TIMEOUT_MS / 1000}s`));
      if (step.done) break;
      completedBytes += step.value.byteLength;
      await throttle(completedBytes - startAt, opts.downloadCapMbps, startedAt, opts.now ?? Date.now, opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))));
      await new Promise<void>((resolve, reject) => out.write(step.value, (err) => (err ? reject(err) : resolve())));
      const elapsedSeconds = Math.max(0.25, ((opts.now ?? Date.now)() - startedAt) / 1000);
      const sample = Math.max(0, completedBytes - startAt) / elapsedSeconds;
      smoothedBytesPerSecond = smoothedBytesPerSecond === 0 ? sample : smoothedBytesPerSecond * 0.75 + sample * 0.25;
      opts.onProgress?.({ completedBytes, totalBytes, status: "downloading", bytesPerSecond: smoothedBytesPerSecond, itemId, itemLabel, itemState: "running" });
    }
  } finally {
    await new Promise<void>((resolve) => out.end(resolve));
  }

  const finalSize = statSync(partPath).size;
  if (opts.expectedBytes && finalSize !== opts.expectedBytes) fail(partPath, `size ${finalSize} != expected ${opts.expectedBytes}`);
  opts.onProgress?.({ completedBytes: finalSize, totalBytes: finalSize, status: "verifying checksum", bytesPerSecond: smoothedBytesPerSecond, itemId, itemLabel, itemState: "verifying" });
  const actual = await sha256OfFile(partPath);
  if (actual !== expectedSha256) fail(partPath, `sha256 ${actual.slice(0, 12)} != expected ${expectedSha256.slice(0, 12)}`);
  renameSync(partPath, destPath);
  opts.onProgress?.({ completedBytes: finalSize, totalBytes: finalSize, status: "download complete", bytesPerSecond: smoothedBytesPerSecond, itemId, itemLabel, itemState: "done" });
}

export async function downloadUrl(url: string, destPath: string, opts: DownloadOptions): Promise<void> {
  if (existsSync(destPath)) return;
  const effectiveOptions = opts.downloadCapMbps === undefined ? { ...opts, downloadCapMbps: defaultCapMbps } : opts;
  let verificationRetried = false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await downloadOnce(url, destPath, effectiveOptions);
      return;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      if (opts.signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      if (err instanceof GatedDownloadError) throw err;
      if (err instanceof DownloadVerificationError) {
        if (verificationRetried) throw err;
        verificationRetried = true;
        opts.onProgress?.({ completedBytes: 0, totalBytes: opts.expectedBytes ?? 0, status: `verification failed, retrying once: ${err.message}`, itemId: basename(destPath), itemLabel: basename(destPath), itemState: "stalled" });
        continue;
      }
      if (attempt >= MAX_ATTEMPTS) throw err;
      const message = (err as Error).message ?? String(err);
      if (/\b(404|403|401)\b/.test(message)) throw err;
      const delaySec = Math.min(5 * 2 ** (attempt - 1), 60);
      opts.onProgress?.({ completedBytes: existsSync(`${destPath}.part`) ? statSync(`${destPath}.part`).size : 0, totalBytes: opts.expectedBytes ?? 0, status: `connection interrupted, resuming in ${delaySec}s (attempt ${attempt}/${MAX_ATTEMPTS - 1}): ${message}`, itemId: basename(destPath), itemLabel: basename(destPath), itemState: "stalled" });
      await new Promise<void>((resolve) => setTimeout(resolve, delaySec * 1000));
    }
  }
}
