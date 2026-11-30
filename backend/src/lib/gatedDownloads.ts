// A download the model host refused because the file is gated (401 or 403). The install job ends with the status `needs_token`, the Stack
// remembers what to retry, and the admin page (and Home, through the same kit page) asks for a Hugging Face access token right where the
// failure shows. Saving the token writes the existing secret setting (`stack.updates.hf_token`, stored encrypted) and starts the same
// installs again, so the person never re-picks the model. The token is never logged, never put in an error and never returned.
import { GatedDownloadError } from "@/lib/download";

export const NEEDS_TOKEN = "needs_token";

export interface GatedDownload { id: string; label: string; host: string; message: string; }
interface Pending extends GatedDownload { retry: () => Promise<unknown>; }

const pending = new Map<string, Pending>();

/** The gated-download error inside an install error, or null. */
export function gatedError(error: unknown): GatedDownloadError | null {
  for (let hop = 0, value: unknown = error; value && hop < 4; hop += 1, value = (value as { cause?: unknown }).cause) if (value instanceof GatedDownloadError) return value;
  return null;
}

/** Remembers a refused install so a saved token can start it again. */
export function noteGated(id: string, label: string, error: GatedDownloadError, retry: () => Promise<unknown>): void {
  pending.set(id, { id, label, host: error.host, message: error.message, retry });
}
export function clearGated(id: string): void { pending.delete(id); }
export function gatedFor(id: string): GatedDownload | null {
  const found = pending.get(id);
  return found ? { id: found.id, label: found.label, host: found.host, message: found.message } : null;
}
export function listGated(): GatedDownload[] { return [...pending.values()].map(({ retry: _retry, ...rest }) => rest); }

/** Starts every refused install again; returns the ids it started. A retry that fails to start is reported, not thrown. */
export async function retryGated(): Promise<{ started: string[]; failed: Array<{ id: string; error: string }> }> {
  const started: string[] = []; const failed: Array<{ id: string; error: string }> = [];
  for (const item of [...pending.values()]) {
    pending.delete(item.id);
    try { await item.retry(); started.push(item.id); } catch (error) { failed.push({ id: item.id, error: error instanceof Error ? error.message : "The download could not start." }); }
  }
  return { started, failed };
}
export function __resetGatedForTests(): void { pending.clear(); }
