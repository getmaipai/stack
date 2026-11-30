import { useEffect, useState } from "react";
import { HardDrive } from "lucide-react";
import { Skeleton } from "@maipai/ui/src/ui/skeleton";
import { api } from "./api";
import { bytes } from "./format";

type Drive = { id: string; label: string; connected: boolean; total_bytes: number; free_bytes: number; used_bytes: number; model_bytes: number };

/** One row per drive: how big it is, and how much of it is models, everything else, and free. Reads the instant (no folder walk) answer. */
export function DiskBars({ drives }: { drives: Drive[] }) {
  return (
    <ul className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {drives.map((d) => {
        const total = d.total_bytes || 1;
        const models = Math.min(d.model_bytes, d.used_bytes);
        const other = Math.max(0, d.used_bytes - models);
        return (
          <li key={d.id} data-testid={`disk-${d.id}`} className="glass flex min-w-0 flex-col gap-2 p-4">
            <div className="flex flex-wrap items-center gap-x-2">
              <HardDrive className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate font-medium">{d.label}</span>
              <span className="text-sm tabular-nums text-muted-foreground">{d.connected ? `${bytes(d.total_bytes)} total` : "Not connected"}</span>
            </div>
            {d.connected ? (
              <>
                <div className="flex h-3 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label={`${d.label}: models ${bytes(models)}, everything else ${bytes(other)}, free ${bytes(d.free_bytes)}`}>
                  <div style={{ width: `${(models / total) * 100}%`, background: "var(--chart-1)" }} />
                  <div style={{ width: `${(other / total) * 100}%`, background: "var(--muted-foreground)" }} />
                </div>
                <p className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
                  <span className="flex items-center gap-1.5"><span aria-hidden="true" className="size-2.5 rounded-full" style={{ background: "var(--chart-1)" }} />Models {bytes(models)}</span>
                  <span className="flex items-center gap-1.5"><span aria-hidden="true" className="size-2.5 rounded-full" style={{ background: "var(--muted-foreground)" }} />Everything else {bytes(other)}</span>
                  <span className="text-muted-foreground">{bytes(d.free_bytes)} free</span>
                </p>
              </>
            ) : <p className="text-sm text-muted-foreground">Plug it in to see what is on it.</p>}
          </li>
        );
      })}
    </ul>
  );
}

export function Disks() {
  const [drives, setDrives] = useState<Drive[] | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => api.storageQuick().then((r) => { if (live) setDrives(r.drives); }).catch(() => undefined);
    void read();
    const timer = setInterval(read, 30000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  if (!drives) return <Skeleton className="h-24 rounded-xl" />;
  return <DiskBars drives={drives} />;
}
