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
  const readings = care ? keyReadings(care) : [];
  const shortName = (n: string) => n.replace(/^NVIDIA GeForce /, "").replace(/ with Max-Q Design$/, "");
  const readingFor = (name: string) => readings.find((r) => r.name === name) ?? null;
  const gpuNames = new Set((hw?.cudaDevices ?? []).map((g) => g.name));
  const otherReadings = readings.filter((r) => !gpuNames.has(r.name));
  const Temp = ({ r }: { r: { temp: StackCareSensor; fan: StackCareSensor | null } | null }) => r ? <span className="flex shrink-0 items-center gap-1.5"><Pill tone={tone(r.temp)}>{reading(r.temp)}</Pill>{r.fan && <span className="text-xs text-muted-foreground">fan {reading(r.fan)}</span>}</span> : null;
  const Row = ({ Icon, name, detail, r }: { Icon: typeof Cpu; name: string; detail: string; r: { temp: StackCareSensor; fan: StackCareSensor | null } | null }) => (
    <li className="flex items-center gap-3 py-2">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{name}</span><span className="block truncate text-xs text-muted-foreground">{detail}</span></span>
      <Temp r={r} />
    </li>
  );
  const unknownMachine = !care || care.machine.kind === "unknown";
  return (
    <section aria-labelledby="pc-h" className="flex flex-col gap-3">
      <SectionHeader id="pc-h" eyebrow="This computer" title={serverName || "This computer"} />
      {failed && !hw && <p className="text-sm text-muted-foreground">The Stack could not read this computer's hardware just now. Reload the page in a moment.</p>}
      {hw && (
        <div className="glass flex flex-col gap-1 p-4" data-testid="care-card">
          <div className="flex items-start gap-3">
            <IconChip Icon={!unknownMachine && care!.machine.kind === "laptop" ? Laptop : Server} tone="primary" size="sm" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{unknownMachine ? osWord(hw) : care!.machine.summary}</p>
              <p className="break-words text-xs text-muted-foreground">{osWord(hw)} · {hw.cpuCount} cores · {hw.isAppleSilicon ? `${hw.unifiedMemoryGb} GB shared memory` : `${hw.totalRamGb} GB memory`}{hw.totalDiskBytes ? ` · ${bytes(hw.freeDiskBytes ?? 0)} free of ${bytes(hw.totalDiskBytes)}` : ""}</p>
            </div>
            {care && care.alerts.length > 0 && <Pill tone="bad">{care.alerts.length} {care.alerts.length === 1 ? "alert" : "alerts"}</Pill>}
          </div>
          <ul className="mt-1 divide-y divide-[var(--fill-2)] border-t border-[var(--fill-2)]" aria-label="Graphics and temperatures">
            {otherReadings.map((r) => <Row key={r.id} Icon={Cpu} name={shortName(r.name)} detail="Processor" r={r} />)}
            {hw.cudaDevices.map((g) => <Row key={g.index} Icon={Gpu} name={shortName(g.name)} detail={`${bytes(g.vramBytes)} video memory${g.usedVramBytes != null ? `, ${bytes(g.usedVramBytes)} in use` : ""}${g.utilizationPct != null ? `, ${Math.round(g.utilizationPct)}% busy` : ""}`} r={readingFor(g.name)} />)}
            {hw.isAppleSilicon && <Row Icon={Gpu} name="Apple silicon graphics" detail={`Shares all ${hw.unifiedMemoryGb} GB of memory with the processor`} r={null} />}
            {!hw.isAppleSilicon && hw.cudaDevices.length === 0 && <Row Icon={Cpu} name="No graphics card found" detail="The Stack runs on the processor" r={null} />}
          </ul>
          {((os && osUpdatesLine(os)) || go) && (
            <div className="mt-1 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-[var(--fill-2)] pt-2 text-sm">
              {os && osUpdatesLine(os) ? <p data-testid="os-line">{go ? <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={() => go("os-updates")}>{osUpdatesLine(os)}</button> : osUpdatesLine(os)}</p> : <span />}
              {go && care && <button type="button" className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline" onClick={() => go("hardware")}><Thermometer className="size-4" aria-hidden="true" />Hardware details</button>}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
