import { useEffect, useState } from "react";
import { HardDrive } from "lucide-react";
import { Skeleton } from "@maipai/ui/src/ui/skeleton";
import { api } from "./api";
import { bytes } from "./format";

type Part = { kind: string; label: string; bytes: number | null; status?: string };
type Drive = { id: string; label: string; connected: boolean; total_bytes: number; free_bytes: number; used_bytes: number; model_bytes: number; parts?: Part[] };

const COLORS: Record<string, string> = { models: "var(--chart-1)", styles: "var(--chart-2)", engines: "var(--chart-3)", stack_data: "var(--chart-4)", app_data: "var(--chart-5)", app_backups: "var(--primary)", other: "var(--muted-foreground)" };

/** What a slice says when its size is not a plain number: still measuring, not readable by the Stack, or only part of it counted. */
export function partText(p: Part): string {
  if (p.status === "not_readable") return `${p.label}: size unknown, not readable`;
  if (p.status === "measuring" || p.bytes === null) return `${p.label}: measuring`;
  // A partial size is shown plainly but rounded down, never up, so it stays a true lower bound; the caveat lives in the tooltip.
  return `${p.label} ${bytes(p.bytes, p.status === "partial")}`;
}

/** The tooltip of a slice: why its number is a lower bound, or why there is none. */
export function partTitle(p: Part): string | undefined {
  if (p.status === "partial") return "partial: some subfolders could not be read";
  if (p.status === "not_readable") return "The Stack's user cannot read this folder.";
  return undefined;
}

/** Older answers carry no parts: fall back to models and everything else. */
const partsOf = (d: Drive): Part[] => d.parts ?? [{ kind: "models", label: "Models", bytes: Math.min(d.model_bytes, d.used_bytes) }, { kind: "other", label: "Everything else", bytes: Math.max(0, d.used_bytes - d.model_bytes) }];

/** One row per drive: how big it is and what its used space is made of (models, engines, Stack data, a program's data and backups, everything else), and free. Reads the instant (no folder walk) answer. */
export function DiskBars({ drives }: { drives: Drive[] }) {
  return (
    <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {drives.map((d) => {
        const total = d.total_bytes || 1;
        const parts = partsOf(d);
        return (
          <li key={d.id} data-testid={`disk-${d.id}`} className="glass flex min-w-0 flex-col gap-2 p-4">
            <div className="flex flex-wrap items-center gap-x-2">
              <HardDrive className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate font-medium">{d.label}</span>
              <span className="text-sm tabular-nums text-muted-foreground">{d.connected ? `${bytes(d.total_bytes)} total` : "Not connected"}</span>
            </div>
            {d.connected ? (
              <>
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label={`${d.label}: ${parts.map(partText).join(", ")}, free ${bytes(d.free_bytes)}`}>
                  {parts.map((p) => <div key={p.kind + p.label} style={{ width: `${((p.bytes ?? 0) / total) * 100}%`, background: COLORS[p.kind] ?? COLORS.other }} />)}
                </div>
                <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
                  {parts.map((p) => (
                    <li key={p.kind + p.label} title={partTitle(p)} data-testid={`part-${p.kind}`} className="flex items-center gap-1.5">
                      <span aria-hidden="true" className="size-2.5 rounded-full" style={{ background: COLORS[p.kind] ?? COLORS.other }} />{partText(p)}
                    </li>
                  ))}
                  <li className="text-muted-foreground">{bytes(d.free_bytes)} free</li>
                </ul>
              </>
            ) : <p className="text-sm text-muted-foreground">Plug it in to see what is on it.</p>}
          </li>
        );
      })}
    </ul>
  );
}

/** What to show when the first read failed: a list read earlier stays on screen, so a later failed refresh says nothing. */
export function driveListNotice(drives: unknown[] | null, failed: boolean): string | null {
  return !drives && failed ? "The drive list is not available: the Stack did not answer. Reload the page, or sign in again if your session ended." : null;
}

export function Disks() {
  const [drives, setDrives] = useState<Drive[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () => api.storageQuick().then((r) => { if (live) { setDrives(r.drives); setFailed(false); } }).catch(() => { if (live) setFailed(true); });
    void read();
    const timer = setInterval(read, 30000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  const notice = driveListNotice(drives, failed);
  if (notice) return <p role="alert" className="text-sm text-muted-foreground">{notice}</p>;
  if (!drives) return <Skeleton className="h-24 rounded-xl" />;
  return <DiskBars drives={drives} />;
}
