import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ArrowUpCircle, Cpu, Fan, Gpu, Laptop, Monitor, Server, Thermometer } from "lucide-react";
import { ProgressRing } from "@maipai/ui/src/ui/progress-ring";
import { osUpdatesLine } from "@maipai/ui/src/stack/StackOsUpdatesPage";
import type { StackCare, StackCareSensor, StackOsUpdates } from "@maipai/ui/src/stack/StackClient";
import { bytes } from "./format";
import { Eyebrow, IconChip, Meter, Pill, SectionHeader } from "./kit";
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

type Reading = { temp: StackCareSensor; fan: StackCareSensor | null };
const shortName = (n: string) => n.replace(/^NVIDIA GeForce /, "").replace(/ with Max-Q Design$/, "");
/** How far a temperature is toward its limit, for a small bar; the sensor's own limits when it has them. */
const heat = (s: StackCareSensor): number => Math.max(0, Math.min(1, (s.value ?? 0) / (s.critical_at ?? (s.warn_at != null ? s.warn_at * 1.15 : 100))));
const barTone = (s: StackCareSensor): "primary" | "warn" | "bad" => { const t = tone(s); return t === "ok" ? "primary" : t; };

/** A separate surface for one fact; the grid decides how wide it is. */
function Card({ children, className, label, testId }: { children: ReactNode; className?: string; label: string; testId?: string }) {
  return <section aria-label={label} data-testid={testId} className={`glass flex min-w-0 flex-col gap-3 p-4${className ? ` ${className}` : ""}`}>{children}</section>;
}
const Caption = ({ children }: { children: ReactNode }) => <Eyebrow>{children}</Eyebrow>;

/** Temperature and fan as one chip each, a fan as a short bar beside its number. */
function Chips({ r }: { r: Reading | null }) {
  if (!r) return null;
  return (
    <span className="flex shrink-0 flex-wrap items-center gap-1.5">
      <Pill tone={tone(r.temp)} Icon={Thermometer}>{reading(r.temp)}</Pill>
      {r.fan && <Pill Icon={Fan}>{reading(r.fan)}</Pill>}
    </span>
  );
}

/** The cards, from data already read. Pure, so every machine shape can be shown and tested without a running Stack. */
export function ThisComputerView({ hw, care, os, go, memory }: { hw: Hardware; care: StackCare | null; os: StackOsUpdates | null; go?: (id: string) => void; memory?: { used: number; total: number } | null }) {
  const readings = care ? keyReadings(care) : [];
  const readingFor = (name: string) => readings.find((r) => r.name === name) ?? null;
  const gpuNames = new Set(hw.cudaDevices.map((g) => g.name));
  const other = readings.filter((r) => !gpuNames.has(r.name));
  const kind = care?.machine.kind ?? "unknown";
  const known = care != null && kind !== "unknown";
  const HeroIcon = kind === "laptop" ? Laptop : kind === "mac" || kind === "desktop" ? Monitor : Server;
  const alerts = care?.alerts ?? [];
  const external = new Set((care?.devices ?? []).filter((d) => d.external).map((d) => d.name));
  const updates = os ? osUpdatesLine(os) : "";
  const pending = os?.pending.length ?? 0;
  const updatesTone = pending > 0 ? (os!.security_count > 0 ? "warn" : "primary") : "ok";
  const ramGb = hw.isAppleSilicon ? hw.unifiedMemoryGb : hw.totalRamGb;
  const memRatio = memory && memory.total > 0 ? memory.used / memory.total : null;
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4" data-testid="care-card">
      <Card label="This computer" className={memRatio != null ? "sm:col-span-2 xl:col-span-2" : "sm:col-span-2 xl:col-span-4"}>
        <div className="flex items-center gap-3 sm:gap-4">
          <IconChip Icon={HeroIcon} tone="primary" size="lg" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-lg font-semibold leading-tight">{known ? care!.machine.summary : osWord(hw)}</p>
            {known && <p className="mt-0.5 break-words text-sm text-muted-foreground">{osWord(hw)}</p>}
          </div>
          {alerts.length > 0 ? <Pill tone="bad">{alerts.length} {alerts.length === 1 ? "alert" : "alerts"}</Pill> : care ? <Pill tone="ok">All normal</Pill> : null}
        </div>
        <p className="flex items-baseline gap-1.5"><span className="text-4xl font-semibold leading-none tracking-tight tabular-nums">{hw.cpuCount}</span><span className="text-sm text-muted-foreground">processor cores</span></p>
        {alerts.length > 0 && (
          <ul className="flex flex-col gap-1" aria-label="Alerts">
            {alerts.slice(0, 3).map((a) => <li key={a.sensor_id} className="flex items-center gap-2 text-sm"><Pill tone={a.level === "critical" ? "bad" : "warn"}>{Math.round(a.value)}{care!.sensors.find((x) => x.id === a.sensor_id)?.unit === "C" ? "°C" : ""}</Pill><span className="min-w-0 truncate">{a.message}</span></li>)}
          </ul>
        )}
      </Card>

      {memRatio != null && <Card label={hw.isAppleSilicon ? "Shared memory" : "Memory"} className="items-center text-center">
        <Caption>{hw.isAppleSilicon ? "Shared memory" : "Memory"}</Caption>
        {memRatio != null ? (
          <>
            <ProgressRing value={memRatio} size={104} strokeWidth={10} label="Memory in use"><span className="text-xl font-semibold tabular-nums">{Math.round(memRatio * 100)}%</span></ProgressRing>
            <p className="text-sm text-muted-foreground">{bytes(memory!.used)} of {bytes(memory!.total)}</p>
          </>
        ) : (
          <p className="my-auto flex items-baseline gap-1.5"><span className="text-4xl font-semibold leading-none tabular-nums">{ramGb}</span><span className="text-sm text-muted-foreground">GB</span></p>
        )}
      </Card>}

      {hw.cudaDevices.map((g) => {
        const r = readingFor(g.name);
        const used = g.usedVramBytes != null && g.vramBytes > 0 ? g.usedVramBytes / g.vramBytes : null;
        return (
          <Card key={g.index} label={shortName(g.name)} className="xl:col-span-2">
            <div className="flex flex-wrap items-center gap-2">
              <IconChip Icon={Gpu} tone="primary" size="sm" />
              <p className="min-w-0 flex-1 truncate font-semibold">{shortName(g.name)}</p>
              {external.has(g.name) && <Pill tone="primary">External</Pill>}
            </div>
            <div className="flex flex-wrap items-end justify-between gap-x-3 gap-y-1">
              <p className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1"><span className="whitespace-nowrap text-3xl font-semibold leading-none tracking-tight tabular-nums">{used != null ? bytes(g.usedVramBytes ?? 0) : bytes(g.vramBytes)}</span><span className="text-sm text-muted-foreground">{used != null ? `of ${bytes(g.vramBytes)} video memory` : "video memory"}</span></p>
              {g.utilizationPct != null && <span className="text-sm tabular-nums text-muted-foreground">{Math.round(g.utilizationPct)}% busy</span>}
            </div>
            {used != null && <Meter value={used} tone={used > 0.9 ? "warn" : "primary"} label={`${shortName(g.name)} video memory in use`} />}
            {r && (
              <div className="grid grid-cols-2 gap-3 text-xs text-muted-foreground">
                <div className="flex flex-col gap-1.5"><span className="flex items-center justify-between"><span>Temperature</span><Pill tone={tone(r.temp)} Icon={Thermometer}>{reading(r.temp)}</Pill></span><Meter value={heat(r.temp)} tone={barTone(r.temp)} label="Temperature" /></div>
                {r.fan ? <div className="flex flex-col gap-1.5"><span className="flex items-center justify-between"><span>Fan</span><Pill Icon={Fan}>{reading(r.fan)}</Pill></span><Meter value={(r.fan.value ?? 0) / 100} label="Fan speed" /></div> : <span />}
              </div>
            )}
          </Card>
        );
      })}

      {hw.isAppleSilicon && (
        <Card label="Graphics" className="sm:col-span-2 xl:col-span-2">
          <div className="flex items-center gap-2"><IconChip Icon={Gpu} tone="primary" size="sm" /><p className="font-semibold">Apple silicon graphics</p></div>
          <p className="text-sm text-muted-foreground">Shares all {hw.unifiedMemoryGb} GB of memory with the processor, so a model can use nearly all of it.</p>
        </Card>
      )}
      {!hw.isAppleSilicon && hw.cudaDevices.length === 0 && (
        <Card label="Graphics" className="sm:col-span-2 xl:col-span-2">
          <div className="flex items-center gap-2"><IconChip Icon={Cpu} tone="muted" size="sm" /><p className="font-semibold">No graphics card found</p></div>
          <p className="text-sm text-muted-foreground">The Stack runs on the processor.</p>
        </Card>
      )}

      {other.length > 0 && (
        <Card label="Temperatures and fans" className="sm:col-span-2 xl:col-span-2">
          <Caption>Temperatures and fans</Caption>
          <ul className="flex flex-col gap-3">
            {other.map((r) => (
              <li key={r.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5">
                <span className="flex min-w-0 items-center gap-2 text-sm font-medium"><Cpu className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="truncate">{shortName(r.name)}</span></span>
                <Chips r={r} />
                <span className="col-span-2"><Meter value={heat(r.temp)} tone={barTone(r.temp)} label={`${shortName(r.name)} temperature`} /></span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {(updates || (go && care)) && (
        <Card label="Updates" className="sm:col-span-2 xl:col-span-2">
          <div className="flex items-center gap-2 text-muted-foreground"><ArrowUpCircle className="size-4" aria-hidden="true" /><Caption>System updates</Caption></div>
          {updates ? <p data-testid="os-line"><Pill tone={updatesTone}>{updates}</Pill></p> : null}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            {updates && go && <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={() => go("os-updates")}>{pending > 0 ? "Review updates" : "Details"}</button>}
            {go && care && <button type="button" className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline" onClick={() => go("hardware")}><Thermometer className="size-4" aria-hidden="true" />Hardware details</button>}
          </div>
        </Card>
      )}
    </div>
  );
}

/** What this Stack is running on: its name, the system, the memory and every graphics card it detected. */
export function ThisComputer({ serverName, go, memory }: { serverName: string; go?: (id: string) => void; memory?: { used: number; total: number } | null }) {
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
      {hw && <ThisComputerView hw={hw} care={care} os={os} go={go} memory={memory} />}
    </section>
  );
}

/** The whole machine in one line for the status card: its name and kind, system, cores, graphics, health and updates. */
export function ThisComputerLine({ serverName, go }: { serverName: string; go?: (id: string) => void }) {
  const [hw, setHw] = useState<Hardware | null>(null);
  const [care, setCare] = useState<StackCare | null>(null);
  const [os, setOs] = useState<StackOsUpdates | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => {
      resourceApi.osUpdates().then((o) => { if (live) setOs(o); }).catch(() => undefined);
      resourceApi.care().then((c) => { if (live) setCare(c); }).catch(() => undefined);
      resourceApi.hardware().then((h) => { if (live) setHw(h.hardware); }).catch(() => undefined);
    };
    read();
    const timer = setInterval(read, 15000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  if (!hw) return null;
  const known = care != null && care.machine.kind !== "unknown";
  const alerts = care?.alerts ?? [];
  const updates = os ? osUpdatesLine(os) : "";
  const pending = os?.pending.length ?? 0;
  const gpu = hw.isAppleSilicon ? "Apple silicon graphics" : hw.cudaDevices.length === 0 ? "no graphics card" : hw.cudaDevices.map((g) => shortName(g.name)).join(", ");
  return (
    <div data-testid="machine-line" className="flex min-w-0 flex-col gap-1 border-t pt-4 text-sm">
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-semibold">{serverName || "This computer"}</span>
        <span className="text-muted-foreground">{known ? care!.machine.summary : osWord(hw)}</span>
        {alerts.length > 0 ? <Pill tone="bad">{alerts.length} {alerts.length === 1 ? "alert" : "alerts"}</Pill> : care ? <Pill tone="ok">All normal</Pill> : null}
      </p>
      <p className="text-muted-foreground">{known ? `${osWord(hw)}, ` : ""}{hw.cpuCount} processor cores, {hw.isAppleSilicon ? `${hw.unifiedMemoryGb} GB shared memory, ` : `${hw.totalRamGb} GB memory, `}{gpu}</p>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {updates && <span data-testid="os-line"><Pill tone={pending > 0 ? (os!.security_count > 0 ? "warn" : "primary") : "ok"}>{updates}</Pill></span>}
        {go && updates && <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={() => go("os-updates")}>{pending > 0 ? "Review updates" : "Details"}</button>}
        {go && care && <button type="button" className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline" onClick={() => go("hardware")}><Thermometer className="size-4" aria-hidden="true" />Temperatures and fans</button>}
      </p>
    </div>
  );
}
