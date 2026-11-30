import { useEffect, useState } from "react";
import { Cpu, Gpu, Laptop, Server, Thermometer } from "lucide-react";
import { osUpdatesLine } from "@maipai/ui/src/stack/StackOsUpdatesPage";
import type { StackCare, StackCareSensor, StackOsUpdates } from "@maipai/ui/src/stack/StackClient";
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

/** The few readings worth a glance on the Overview: the hottest temperature of each device, with its fan beside it when it has one. */
export function keyReadings(care: StackCare): Array<{ id: string; name: string; temp: StackCareSensor; fan: StackCareSensor | null }> {
  const rows: Array<{ id: string; name: string; temp: StackCareSensor; fan: StackCareSensor | null }> = [];
  for (const d of care.devices) {
    if (d.kind === "computer") continue;
    const own = care.sensors.filter((s) => s.device_id === d.id);
    const temps = own.filter((s) => s.kind === "temperature" && s.value != null).sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
    if (temps.length === 0) continue;
    rows.push({ id: d.id, name: d.name, temp: temps[0]!, fan: own.find((s) => s.kind === "fan_speed" && s.value != null) ?? null });
  }
  return rows.slice(0, 6);
}
const reading = (s: StackCareSensor): string => `${Math.round(s.value ?? 0)}${s.unit === "C" ? "°C" : s.unit}`;
const tone = (s: StackCareSensor): "ok" | "warn" | "bad" => (s.critical_at != null && (s.value ?? 0) >= s.critical_at ? "bad" : s.warn_at != null && (s.value ?? 0) >= s.warn_at ? "warn" : "ok");

/** What this Stack is running on: its name, the system, the memory and every graphics card it detected. */
export function ThisComputer({ serverName, go }: { serverName: string; go?: (id: string) => void }) {
  const [hw, setHw] = useState<Hardware | null>(null);
  const [care, setCare] = useState<StackCare | null>(null);
  const [os, setOs] = useState<StackOsUpdates | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () => {
      resourceApi.osUpdates().then((o) => { if (live) setOs(o); }).catch(() => undefined);
      resourceApi.care().then((c) => { if (live) setCare(c); }).catch(() => undefined);
      return resourceApi.hardware().then((h) => { if (live) { setHw(h.hardware); setFailed(false); } }).catch(() => { if (live) setFailed(true); });
    };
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
          {care && care.machine.kind !== "unknown" && (
            <div className="glass flex items-start gap-3 p-4 md:col-span-2" data-testid="care-card">
              <IconChip Icon={care.machine.kind === "laptop" ? Laptop : Server} tone="primary" size="sm" />
              <div className="min-w-0 flex-1">
                <p className="font-semibold">{care.machine.summary}</p>
                <p className="break-words text-sm text-muted-foreground">{care.machine.name}</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {keyReadings(care).map((r) => (
                    <Pill key={r.id} tone={tone(r.temp)}>{r.name.replace(/^NVIDIA GeForce /, "").replace(/ with Max-Q Design$/, "")}: {reading(r.temp)}{r.fan ? `, fan ${reading(r.fan)}` : ""}</Pill>
                  ))}
                  {care.alerts.length > 0 && <Pill tone="bad">{care.alerts.length} {care.alerts.length === 1 ? "alert" : "alerts"}</Pill>}
                </div>
                {os && osUpdatesLine(os) && <p className="mt-2 text-sm" data-testid="os-line">{go ? <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={() => go("os-updates")}>{osUpdatesLine(os)}</button> : osUpdatesLine(os)}</p>}
              </div>
              {go && <button type="button" className="inline-flex shrink-0 items-center gap-1 text-sm text-primary underline-offset-4 hover:underline" onClick={() => go("hardware")}><Thermometer className="size-4" aria-hidden="true" />Hardware</button>}
            </div>
          )}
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
