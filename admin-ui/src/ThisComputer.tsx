import { useEffect, useState } from "react";
import { Cpu, Gpu, Server } from "lucide-react";
import { bytes } from "./format";
import { IconChip, Pill, SectionHeader } from "./kit";
import { resourceApi } from "./resourceApi";
import type { Hardware } from "./resourceData";

/** The one line that says what the Stack found on this computer, in words a person can check. */
export function gpuSummary(hw: Hardware): string {
  if (hw.isAppleSilicon) return `Apple silicon, ${hw.unifiedMemoryGb} GB of shared memory`;
  if (hw.cudaDevices.length === 0) return "No graphics card found. The Stack runs on the processor.";
  return `${hw.cudaDevices.length} graphics ${hw.cudaDevices.length === 1 ? "card" : "cards"} found`;
}

export function osWord(hw: Hardware): string {
  const os = hw.platform === "darwin" ? "macOS" : hw.platform === "linux" ? "Linux" : hw.platform === "win32" ? "Windows" : hw.platform;
  return `${os} ${hw.osVersion}, ${hw.arch}`;
}

/** What this Stack is running on: its name, the system, the memory and every graphics card it detected. */
export function ThisComputer({ serverName }: { serverName: string }) {
  const [hw, setHw] = useState<Hardware | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () => resourceApi.hardware().then((h) => { if (live) { setHw(h.hardware); setFailed(false); } }).catch(() => { if (live) setFailed(true); });
    void read();
    const timer = setInterval(read, 15000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  return (
    <section aria-labelledby="pc-h" className="flex flex-col gap-3">
      <SectionHeader id="pc-h" eyebrow="This computer" title={serverName || "This computer"} />
      {failed && !hw && <p className="text-sm text-muted-foreground">The Stack could not read this computer's hardware just now. Reload the page in a moment.</p>}
      {hw && (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="glass flex items-start gap-3 p-4">
            <IconChip Icon={Server} tone="primary" size="sm" />
            <div className="min-w-0">
              <p className="font-semibold">{osWord(hw)}</p>
              <p className="text-sm text-muted-foreground">{hw.cpuCount} processor cores, {hw.isAppleSilicon ? `${hw.unifiedMemoryGb} GB shared memory` : `${hw.totalRamGb} GB memory`}{hw.totalDiskBytes ? `, ${bytes(hw.freeDiskBytes ?? 0)} free of ${bytes(hw.totalDiskBytes)} disk` : ""}</p>
            </div>
          </div>
          {hw.cudaDevices.map((g) => (
            <div key={g.index} className="glass flex items-start gap-3 p-4">
              <IconChip Icon={Gpu} tone="ok" size="sm" />
              <div className="min-w-0 flex-1">
                <p className="break-words font-semibold">{g.name}</p>
                <p className="text-sm text-muted-foreground">{bytes(g.vramBytes)} video memory{g.usedVramBytes != null ? `, ${bytes(g.usedVramBytes)} in use` : ""}{g.utilizationPct != null ? `, ${Math.round(g.utilizationPct)}% busy` : ""}</p>
              </div>
              <Pill tone="ok">Detected</Pill>
            </div>
          ))}
          {hw.isAppleSilicon && (
            <div className="glass flex items-start gap-3 p-4">
              <IconChip Icon={Gpu} tone="ok" size="sm" />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">Apple silicon graphics</p>
                <p className="text-sm text-muted-foreground">Shares all {hw.unifiedMemoryGb} GB of memory with the processor.</p>
              </div>
              <Pill tone="ok">Detected</Pill>
            </div>
          )}
          {!hw.isAppleSilicon && hw.cudaDevices.length === 0 && (
            <div className="glass flex items-start gap-3 p-4">
              <IconChip Icon={Cpu} tone="muted" size="sm" />
              <p className="text-sm text-muted-foreground">{gpuSummary(hw)}</p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
