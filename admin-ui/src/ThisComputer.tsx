import { useEffect, useState } from "react";
import { AlertTriangle, Cpu, Gpu, Laptop, Monitor, Server, Thermometer } from "lucide-react";
import { osUpdatesLine } from "@maipai/ui/src/stack/StackOsUpdatesPage";
import type { StackCare, StackCareSensor, StackOsUpdates } from "@maipai/ui/src/stack/StackClient";
import { bytes } from "./format";
import { Eyebrow, IconChip, Meter, Pill, SectionHeader } from "./kit";
import type { Tone } from "./kit";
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

/** Temperature and fan as two small colored chips; nothing at all when the computer reports neither. */
function Chips({ r }: { r: Reading | null }) {
  if (!r) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <Pill tone={tone(r.temp)} Icon={Thermometer}>{reading(r.temp)}</Pill>
      {r.fan && <Pill>Fan {reading(r.fan)}</Pill>}
    </span>
  );
}

/** One quiet tile: a small label, one big number, and a meter only when the number is a share of something. */
function Fact({ label, value, unit, hint, meter, meterTone, meterLabel }: { label: string; value: string; unit?: string; hint?: string; meter?: number; meterTone?: "primary" | "warn" | "bad"; meterLabel?: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-xl bg-[var(--fill-1)] p-3">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-xl font-semibold leading-none tracking-tight tabular-nums">{value}{unit && <span className="ms-1 text-sm font-normal text-muted-foreground">{unit}</span>}</span>
      {meter !== undefined && <Meter value={meter} tone={meterTone} label={meterLabel ?? label} />}
      {hint && <span className="truncate text-xs text-muted-foreground">{hint}</span>}
    </div>
  );
}

const ROW = "grid items-center gap-x-4 gap-y-1.5 rounded-xl bg-[var(--fill-1)] p-3 sm:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)_6.5rem_9.5rem] sm:[&>*:last-child]:justify-self-end";

/** One cell per device that reports a reading, colored by its worst state; and what to say about the ones that are not fine. */
export function deviceCells(care: StackCare | null): Array<{ key: string; name: string; tone: "ok" | "warn" | "bad" }> {
  const readings = care ? keyReadings(care) : [];
  const rank = { ok: 0, warn: 1, bad: 2 } as const;
  return readings.map((r) => {
    const alert = care!.alerts.find((a) => a.device_id === r.id);
    const t = tone(r.temp);
    const level = alert ? (alert.level === "critical" ? "bad" : "warn") : "ok";
    return { key: r.id, name: shortName(r.name), tone: rank[level] > rank[t] ? level : t };
  });
}

/** The card itself, from data already read. Pure, so every machine shape can be shown and tested without a running Stack. */
export function ThisComputerView({ hw, care, os, go }: { hw: Hardware; care: StackCare | null; os: StackOsUpdates | null; go?: (id: string) => void }) {
  const readings = care ? keyReadings(care) : [];
  const readingFor = (name: string) => readings.find((r) => r.name === name) ?? null;
  const gpuNames = new Set(hw.cudaDevices.map((g) => g.name));
  const cpuReadings = readings.filter((r) => !gpuNames.has(r.name));
  const kind = care?.machine.kind ?? "unknown";
  const HeroIcon = kind === "laptop" ? Laptop : kind === "mac" || kind === "desktop" ? Monitor : Server;
  const alerts = care?.alerts.length ?? 0;
  const external = new Set((care?.devices ?? []).filter((d) => d.external).map((d) => d.name));
  const diskUsed = hw.totalDiskBytes ? 1 - (hw.freeDiskBytes ?? 0) / hw.totalDiskBytes : null;
  const updates = os ? osUpdatesLine(os) : "";
  const updatesTone = os && os.pending.length > 0 ? (os.security_count > 0 ? "warn" : "primary") : "ok";
  const gpuRows: Array<{ key: string; name: string; ext: boolean; used: number | null; vram: string; busy: number | null; r: Reading | null }> = hw.cudaDevices.map((g) => ({
    key: String(g.index), name: shortName(g.name), ext: external.has(g.name), used: g.usedVramBytes != null && g.vramBytes > 0 ? g.usedVramBytes / g.vramBytes : null,
    vram: g.usedVramBytes != null ? `${bytes(g.usedVramBytes)} of ${bytes(g.vramBytes)}` : bytes(g.vramBytes), busy: g.utilizationPct ?? null, r: readingFor(g.name),
  }));
  const cells = deviceCells(care);
  const hot = cells.filter((c) => c.tone !== "ok").length;
  const stripLabel = hot === 0 ? `${cells.length} devices, all normal` : `${cells.length} devices, ${hot} ${hot === 1 ? "needs" : "need"} a look`;
  const attention: Array<{ key: string; title: string; sub: string; chip: string; tone: Tone }> = (care?.alerts ?? []).map((a) => ({
    key: a.sensor_id, title: a.message, sub: shortName(care!.devices.find((d) => d.id === a.device_id)?.name ?? "This computer"), chip: `${Math.round(a.value)}${care!.sensors.find((x) => x.id === a.sensor_id)?.unit === "C" ? "°C" : ""}`, tone: a.level === "critical" ? "bad" : "warn",
  }));
  return (
    <div className="glass flex flex-col gap-4 p-4 sm:p-5" data-testid="care-card">
      <div className="flex items-center gap-3 sm:gap-4">
        <IconChip Icon={HeroIcon} tone="primary" size="lg" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-lg font-semibold leading-tight">{care && kind !== "unknown" ? care.machine.summary : osWord(hw)}</p>
          {care && kind !== "unknown" && <p className="mt-0.5 break-words text-sm text-muted-foreground">{osWord(hw)}</p>}
        </div>
        {alerts > 0 ? <Pill tone="bad">{alerts} {alerts === 1 ? "alert" : "alerts"}</Pill> : care ? <Pill tone="ok">All normal</Pill> : null}
      </div>

      <div className="grid grid-cols-3 gap-2" aria-label="Processor, memory and disk">
        <Fact label="Processor" value={String(hw.cpuCount)} unit="cores" hint={cpuReadings[0] ? shortName(cpuReadings[0].name) : undefined} />
        <Fact label={hw.isAppleSilicon ? "Shared memory" : "Memory"} value={String(hw.isAppleSilicon ? hw.unifiedMemoryGb : hw.totalRamGb)} unit="GB" hint={hw.isAppleSilicon ? "Shared with graphics" : undefined} />
        {hw.totalDiskBytes ? (
          <Fact label="Disk free" value={bytes(hw.freeDiskBytes ?? 0)} hint={`of ${bytes(hw.totalDiskBytes)}`} meter={diskUsed ?? 0} meterTone={diskUsed != null && diskUsed > 0.9 ? "bad" : diskUsed != null && diskUsed > 0.8 ? "warn" : "primary"} meterLabel="Disk used" />
        ) : null}
      </div>

      {cells.length > 1 && (
        <div className="flex flex-col gap-2" data-testid="device-strip">
          <div className="flex gap-1" role="img" aria-label={stripLabel}>
            {cells.map((c) => <span key={c.key} title={c.name} className="h-2 flex-1 rounded-sm" style={{ background: c.tone === "bad" ? "var(--status-error)" : c.tone === "warn" ? "var(--status-warning)" : "var(--status-ok)" }} />)}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-x-3 text-[0.6875rem] uppercase tracking-wider text-muted-foreground"><span>One cell = one device</span><span>{stripLabel}</span></div>
        </div>
      )}

      {attention.length > 0 && (
        <div className="flex flex-col gap-1" data-testid="attention">
          <Eyebrow>Needs attention</Eyebrow>
          <ul className="divide-y divide-[var(--fill-2)]">
            {attention.map((a) => (
              <li key={a.key} className="flex items-center gap-3 py-2">
                <IconChip Icon={a.tone === "bad" ? AlertTriangle : Thermometer} tone={a.tone} size="sm" />
                <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{a.title}</span><span className="block truncate text-xs text-muted-foreground">{a.sub}</span></span>
                <Pill tone={a.tone}>{a.chip}</Pill>
              </li>
            ))}
          </ul>
        </div>
      )}

      {(gpuRows.length > 0 || cpuReadings.length > 0 || hw.isAppleSilicon) && (
        <div className="flex flex-col gap-1">
          <Eyebrow>Graphics and temperatures</Eyebrow>
          <ul className="flex flex-col gap-2" aria-label="Graphics and temperatures">
            {cpuReadings.map((r) => (
              <li key={r.id} className={ROW}>
                <span className="flex min-w-0 items-center gap-2"><Cpu className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="truncate text-sm font-medium">{shortName(r.name)}</span></span>
                <span className="text-xs text-muted-foreground">Processor</span>
                <span />
                <Chips r={r} />
              </li>
            ))}
            {gpuRows.map((g) => (
              <li key={g.key} className={ROW}>
                <span className="flex min-w-0 items-center gap-2"><Gpu className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="truncate text-sm font-medium">{g.name}</span>{g.ext && <Pill tone="primary">External</Pill>}</span>
                {g.used != null ? <Meter value={g.used} tone={g.used > 0.9 ? "warn" : "primary"} label={`${g.name} video memory in use`} /> : <span />}
                <span className="text-xs tabular-nums text-muted-foreground sm:text-end">{g.vram}{g.busy != null && <span className="block">{Math.round(g.busy)}% busy</span>}</span>
                <Chips r={g.r} />
              </li>
            ))}
            {hw.isAppleSilicon && (
              <li className="flex items-center gap-3 rounded-xl bg-[var(--fill-1)] p-3">
                <Gpu className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">Apple silicon graphics</span><span className="block text-xs text-muted-foreground">Shares all {hw.unifiedMemoryGb} GB of memory with the processor</span></span>
              </li>
            )}
          </ul>
        </div>
      )}
      {!hw.isAppleSilicon && hw.cudaDevices.length === 0 && <p className="text-sm text-muted-foreground">No graphics card found. The Stack runs on the processor.</p>}

      {(updates || (go && care)) && (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[var(--fill-2)] pt-3 text-sm">
          {updates ? (
            <p data-testid="os-line" className="flex items-center gap-2"><Pill tone={updatesTone}>{updates}</Pill>{go && <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={() => go("os-updates")}>{os && os.pending.length > 0 ? "Review" : "Details"}</button>}</p>
          ) : <span />}
          {go && care && <button type="button" className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline" onClick={() => go("hardware")}><Thermometer className="size-4" aria-hidden="true" />Hardware details</button>}
        </div>
      )}
    </div>
  );
}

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
      {hw && <ThisComputerView hw={hw} care={care} os={os} go={go} />}
    </section>
  );
}
