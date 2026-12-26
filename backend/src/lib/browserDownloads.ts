// BROWSER-05: the download quarantine of one hosted browser session. Chromium writes a download into a folder inside the
// session's own machine, named by an opaque id; the Stack only counts bytes, cuts a download off at the cap, hashes the
// finished file and lists it. Nothing here opens, parses, unpacks or runs a file, and an agent has no call that reads one:
// the copy-out route is refused while the agent holds control. The folder goes with the machine when the session closes.
export const QUARANTINE_DIR = "/tmp/quarantine";
/** Files kept per session; the next download is refused, not queued. */
export const MAX_DOWNLOADS = 20;
export const MB = 1024 * 1024;

export type DownloadState = "downloading" | "ready" | "refused" | "failed";

export interface DownloadRecord {
  id: string;
  state: DownloadState;
  bytes: number;
  sha256: string | null;
  /** A plain sentence when the file was refused or failed. */
  reason: string | null;
  /** The name the site suggested. Page-controlled, so it leaves the Stack only inside `untrusted_content`. */
  name: string;
}

/** A file name from a page, made safe to show and to put in a header: no path, no control characters, bounded length. */
export function cleanFileName(raw: string): string {
  const base = raw.replaceAll("\\", "/").split("/").pop() ?? "";
  const cleaned = [...base].filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127 && !'"<>:|?*'.includes(ch)).join("").trim().replace(/^\.+/, "").slice(0, 120);
  return cleaned.length > 0 ? cleaned : "download";
}

/** Chromium's download ids are GUIDs; anything else never reaches a path or a command. */
export const isDownloadId = (id: string): boolean => /^[0-9a-fA-F-]{8,64}$/.test(id);

export interface QuarantineHost {
  /** Stops a download and deletes its partial file. */
  cancel(id: string): Promise<void>;
  /** Hash of the finished file, computed inside the machine; null when it could not be read. */
  hash(id: string): Promise<string | null>;
}

export class Quarantine {
  private readonly records = new Map<string, DownloadRecord>();
  constructor(private readonly host: QuarantineHost, private readonly capBytes: number) {}

  list(): DownloadRecord[] { return [...this.records.values()]; }
  get(id: string): DownloadRecord | undefined { return this.records.get(id); }
  get cap(): number { return this.capBytes; }

  /** Chromium announced a download. Over the file limit it is cut off at once. */
  async begin(id: string, suggestedName: string): Promise<void> {
    if (!isDownloadId(id) || this.records.has(id)) return;
    const record: DownloadRecord = { id, state: "downloading", bytes: 0, sha256: null, reason: null, name: cleanFileName(suggestedName) };
    this.records.set(id, record);
    if ([...this.records.values()].filter((r) => r.state !== "refused").length > MAX_DOWNLOADS) await this.refuse(record, `This session already holds ${MAX_DOWNLOADS} downloads. Close it to start clean.`);
  }

  /** Chromium reported progress. A file over the cap is cut off the moment the cap is crossed, or as soon as its declared size is known. */
  async progress(id: string, received: number, total: number, state: "inProgress" | "completed" | "canceled"): Promise<void> {
    const record = this.records.get(id);
    if (!record || record.state === "refused") return;
    record.bytes = Math.max(record.bytes, received);
    if (state === "inProgress" && (received > this.capBytes || total > this.capBytes)) { await this.refuse(record, `The file is larger than the ${Math.round(this.capBytes / MB)} MB limit, so it was cut off. Raise the limit in Settings, Browser.`); return; }
    if (state === "canceled") { if (record.state === "downloading") { record.state = "failed"; record.reason = "The download was cancelled before it finished."; } return; }
    if (state === "completed") {
      if (received > this.capBytes) { await this.refuse(record, `The file is larger than the ${Math.round(this.capBytes / MB)} MB limit, so it was removed.`); return; }
      record.sha256 = await this.host.hash(id);
      record.state = "ready";
    }
  }

  private async refuse(record: DownloadRecord, reason: string): Promise<void> {
    record.state = "refused"; record.reason = reason; record.sha256 = null;
    await this.host.cancel(record.id).catch(() => undefined);
    // A page that spams downloads must not grow the map: keep only the newest MAX_DOWNLOADS refused records.
    const refused = [...this.records.values()].filter((r) => r.state === "refused");
    for (const old of refused.slice(0, Math.max(0, refused.length - MAX_DOWNLOADS))) this.records.delete(old.id);
  }
}
