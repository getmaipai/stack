// NEEDS-ATTENTION-01: every source that feeds the Health list through the registry (attention.ts). Each provider is a factory over a
// small plain-data view of its source, so a test hands it fake inputs and the real wiring reads the live module. To add a source:
// write a factory here, add it to `defaultProviders`. Severity rule: something a person should do is `warning` or louder; good to
// know is `info`. Each item names one fix: a Stack action, or `open_screen` for the screen that holds it.
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { meta } from "@/db/schema";
import { overview as careOverview } from "@/care/registry";
import { careEnv } from "@/care/env";
import { providerFor, applyAllowed, osUpdatesState } from "@/osupdates/service";
import { isNewerTag, selfUpdateState } from "@/lib/selfUpdate";
import { listJobs } from "@/lib/jobs";
import { listRoutes } from "@/egress/store";
import { adminAccess } from "@/lib/adminAccess";
import { readSettings } from "@/settings";
import { listNotifiers } from "@/notify/store";
import { updatesState } from "@/updates/catalog";
import { DISK_MARGIN_BYTES } from "@/lib/components";
import { browserDisplayProvider } from "@/lib/browserDisplay";
import { registerAttentionProvider, type AttentionProblem, type AttentionProvider } from "@/lib/attention";

const open = (label: string, screen: string) => ({ label, action: "open_screen" as const, screen });
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";

// --- Disk -------------------------------------------------------------------------------------------------------------------
export function diskProvider(): AttentionProvider {
  return {
    id: "disk", prefix: "disk-full",
    collect: async (ctx) => {
      const free = (await ctx.hardware()).freeDiskBytes;
      if (typeof free !== "number" || free >= DISK_MARGIN_BYTES) return [];
      return [{ code: "disk-full", severity: "warning", title: "The disk is nearly full", text: `The disk is nearly full: about ${Math.round(free / 1_000_000_000)} GB free. Downloads and new pictures will fail.`, cause: "Free space is below the margin the Stack keeps for downloads.", fix: open("Free space", "models") }];
    },
  };
}

// --- Operating system updates -------------------------------------------------------------------------------------------------
export interface OsView { supported: boolean; pending: number; security: number; reboot_required: boolean; apply_wanted: boolean; helper_problem: string | null }
export async function realOsView(): Promise<OsView> {
  const state = await osUpdatesState();
  if (!state.supported) return { supported: false, pending: 0, security: 0, reboot_required: false, apply_wanted: false, helper_problem: null };
  const env = careEnv();
  return { supported: true, pending: state.pending?.length ?? 0, security: state.security_count ?? 0, reboot_required: state.reboot_required === true, apply_wanted: applyAllowed(), helper_problem: providerFor(env)?.applyBlocked(env) ?? null };
}
export function osUpdatesProvider(view: () => Promise<OsView> = realOsView): AttentionProvider {
  return {
    id: "os-updates", prefix: "os-updates.", intervalMs: 10 * 60_000,
    collect: async () => {
      const os = await view();
      if (!os.supported) return [];
      const out: AttentionProblem[] = [];
      if (os.reboot_required) out.push({ code: "os-updates.restart-needed", severity: "warning", title: "This computer needs a restart", text: "An installed update only takes effect after the computer restarts.", cause: "The operating system says a restart is required.", snoozable: true, fix: open("Open Computer updates", "os-updates") });
      if (os.security > 0) out.push({ code: "os-updates.security", severity: "warning", title: "Security updates are waiting", text: `${plural(os.security, "security update is", "security updates are")} ready to install on this computer.`, cause: "The operating system lists security updates that are not installed.", snoozable: true, fix: open("Open Computer updates", "os-updates") });
      else if (os.pending > 0) out.push({ code: "os-updates.available", severity: "info", title: "Computer updates are available", text: `${plural(os.pending, "update is", "updates are")} ready to install on this computer.`, cause: "The operating system lists updates that are not installed.", snoozable: true, fix: open("Open Computer updates", "os-updates") });
      if (os.apply_wanted && os.helper_problem) out.push({ code: "os-updates.helper-missing", severity: "warning", title: "The Stack cannot install updates yet", text: os.helper_problem, cause: "Installing updates is switched on, but the part that does it with administrator rights is not ready.", snoozable: true, fix: open("Open Computer updates", "os-updates") });
      return out;
    },
  };
}

// --- The Stack's own release ----------------------------------------------------------------------------------------------------
export interface SelfView { checks_enabled: boolean; installed: string; available: string | null; run_state: string; run_message: string | null }
export function realSelfView(): SelfView { const s = selfUpdateState(); return { checks_enabled: s.checks_enabled, installed: s.installed, available: s.available, run_state: s.run.state, run_message: s.run.message }; }
export function stackReleaseProvider(view: () => SelfView = realSelfView): AttentionProvider {
  return {
    id: "stack-release", prefix: "stack-release.",
    collect: () => {
      const s = view();
      const out: AttentionProblem[] = [];
      if (s.run_state === "failed" || s.run_state === "rolled_back") out.push({ code: "stack-release.update-failed", severity: "warning", title: s.run_state === "failed" ? "The last Stack update failed" : "The last Stack update was undone", text: s.run_message ?? "The Stack stayed on the version it had.", cause: "The installer could not finish the update, so the earlier version is still running.", snoozable: true, fix: open("Open Stack version", "stack-version") });
      if (s.checks_enabled && s.available && isNewerTag(s.available, s.installed)) out.push({ code: "stack-release.available", severity: "info", title: "A newer Stack is available", text: `Stack ${s.available} is out; this one is ${s.installed}.`, cause: "The update check found a newer release.", snoozable: true, fix: open("Open Stack version", "stack-version") });
      return out;
    },
  };
}

// --- Engines and models with a newer pinned build ---------------------------------------------------------------------------------
export interface PartsView { engines: Array<{ name: string; installed: string | null; available: string | null }>; models: Array<{ id: string; available: string | null }> }
export function realPartsView(): PartsView { const s = updatesState(); return { engines: s.checksEnabled ? s.engines : [], models: s.checksEnabled ? s.models.entries : [] }; }
export function partsUpdatesProvider(view: () => PartsView = realPartsView): AttentionProvider {
  return {
    id: "parts-updates", prefix: "updates-available.",
    collect: () => {
      const v = view();
      const engines = v.engines.filter((e) => e.available && e.available !== e.installed);
      const models = v.models.filter((m) => m.available);
      const out: AttentionProblem[] = [];
      if (engines.length) out.push({ code: "updates-available.engines", severity: "info", title: engines.length === 1 ? `A newer ${engines[0]!.name} is available` : "Newer engines are available", text: `${plural(engines.length, "engine has", "engines have")} a newer tested build ready to install.`, cause: "The catalog lists a newer build than the one installed.", snoozable: true, fix: open("Open Updates", "updates") });
      if (models.length) out.push({ code: "updates-available.models", severity: "info", title: models.length === 1 ? "A model has a newer version" : "Models have newer versions", text: `${plural(models.length, "model has", "models have")} a newer version ready to install.`, cause: "The catalog lists a newer revision than the one installed.", snoozable: true, fix: open("Open Updates", "updates") });
      return out;
    },
  };
}

// --- Downloads that are stuck -----------------------------------------------------------------------------------------------------
export interface JobView { id: string; kind: string; state: string; status: string | null; reason: string | null }
export const realJobs = (): JobView[] => listJobs().map((j) => ({ id: j.id, kind: j.kind, state: j.state, status: j.status ?? null, reason: j.reason ?? null }));
export function downloadsProvider(view: () => JobView[] = realJobs): AttentionProvider {
  return {
    id: "downloads", prefix: "downloads.",
    collect: () => {
      const jobs = view();
      const out: AttentionProblem[] = [];
      const needsToken = jobs.filter((j) => j.state === "waiting_for_you" || j.status === "needs_token");
      if (needsToken.length) out.push({ code: "downloads.needs-token", severity: "warning", title: "A download needs a Hugging Face token", text: `${plural(needsToken.length, "download is", "downloads are")} waiting because the model host wants a free access token. Paste one on the Models page and the download continues.`, cause: "The model host refused the file because it is gated.", fix: open("Open Models", "models") });
      const stalled = jobs.filter((j) => j.state === "stalled");
      if (stalled.length) out.push({ code: "downloads.stalled", severity: "warning", title: "A download has stalled", text: `${plural(stalled.length, "download has", "downloads have")} stopped making progress. ${stalled[0]!.reason ?? ""}`.trim(), cause: "No bytes arrived for a while; the connection or the disk may be the problem.", fix: open("Open Models", "models") });
      return out;
    },
  };
}

// --- Settings and the admin listener ------------------------------------------------------------------------------------------------
export interface SettingsView { pending: Array<{ key: string; label: string }>; tailscale: "listening" | "restart_pending" | "no_address" | "off" }
export function realSettingsView(): SettingsView {
  const pending = readSettings().filter((s) => s.pending !== null && s.pending !== undefined && JSON.stringify(s.pending) !== JSON.stringify(s.in_effect)).map((s) => ({ key: s.key, label: s.label }));
  return { pending, tailscale: adminAccess().tailscale.state };
}
export function settingsProvider(view: () => SettingsView = realSettingsView): AttentionProvider {
  return {
    id: "settings", prefix: "settings-",
    collect: () => {
      const v = view();
      const out: AttentionProblem[] = [];
      if (v.pending.length) out.push({ code: "settings-restart.needed", severity: "warning", title: "A setting waits for a restart", text: `${v.pending.length === 1 ? `"${v.pending[0]!.label}" is saved but not in use yet` : `${v.pending.length} saved settings are not in use yet`}. They take effect when the Stack restarts.`, cause: "These settings are read once, when the Stack starts.", snoozable: true, fix: open("Open Settings", "settings") });
      if (v.tailscale === "no_address") out.push({ code: "settings-admin.tailscale-no-address", severity: "warning", title: "The admin page is not reachable over Tailscale", text: "Tailscale access is switched on, but this computer has no Tailscale address, so only this computer can open the admin page.", cause: "Tailscale is not signed in or not running on this computer.", snoozable: true, fix: open("Open Settings", "settings") });
      return out;
    },
  };
}

// --- Network routes ---------------------------------------------------------------------------------------------------------------------
export interface RouteView { name: string; state: string; paused: boolean }
export const realRoutes = (): RouteView[] => listRoutes().map((r) => ({ name: r.name, state: r.state, paused: r.paused }));
export function egressProvider(view: () => RouteView[] = realRoutes): AttentionProvider {
  return {
    id: "egress", prefix: "egress-route.",
    collect: () => view().filter((r) => !r.paused && (r.state === "down" || r.state === "needs_login")).map((r): AttentionProblem => r.state === "down"
      ? { code: `egress-route.down.${slug(r.name)}`, severity: "error", title: `The route "${r.name}" is down`, text: `Traffic that uses "${r.name}" is being refused instead of going out directly, on purpose.`, cause: "Three requests in a row could not reach the proxy.", fix: open("Open Network routes", "connections") }
      : { code: `egress-route.login.${slug(r.name)}`, severity: "warning", title: `The route "${r.name}" needs a sign-in`, text: `The proxy behind "${r.name}" asked for a login, so nothing uses it yet.`, cause: "The proxy refused the saved credentials.", fix: open("Open Network routes", "connections") }),
  };
}

// --- Hardware care ----------------------------------------------------------------------------------------------------------------------
export interface CareView {
  sampled: boolean;
  alerts: Array<{ sensor_id: string; level: "warning" | "critical"; message: string }>;
  sensors: Array<{ id: string; label: string; kind: string; value: number | null }>;
  devices: Array<{ id: string; name: string; external: boolean }>;
  controls: Array<{ id: string; label: string; value: string | number | null; automatic: string | number | null; held: boolean }>;
  management: { allowed: boolean; helper_installed: boolean };
  platform: string;
}
const SEEN_KEY = "attention.care.seenExternal";
export interface SeenStore { load(): Record<string, string>; save(value: Record<string, string>): void }
export const realSeen: SeenStore = {
  load: () => { try { return JSON.parse(db.select({ value: meta.value }).from(meta).where(eq(meta.key, SEEN_KEY)).get()?.value ?? "{}") as Record<string, string>; } catch { return {}; } },
  save: (value) => { const text = JSON.stringify(value); db.insert(meta).values({ key: SEEN_KEY, value: text }).onConflictDoUpdate({ target: meta.key, set: { value: text } }).run(); },
};
export function realCareView(): CareView {
  const o = careOverview();
  return {
    sampled: o.sampled_at !== null, alerts: o.alerts.map((a) => ({ sensor_id: a.sensor_id, level: a.level, message: a.message })),
    sensors: o.sensors.map((s) => ({ id: s.id, label: s.label, kind: s.kind, value: s.value })), devices: o.devices.map((d) => ({ id: d.id, name: d.name, external: d.external })),
    controls: o.controls.map((c) => ({ id: c.id, label: c.label, value: c.value, automatic: c.automatic, held: c.held !== null })),
    management: { allowed: o.management.allowed, helper_installed: o.management.helper_installed }, platform: careEnv().platform,
  };
}
/** A fan at 0 while something on the machine is this hot is a fan that stopped, not one idling. */
export const FAN_STOPPED_HOT_C = 75;
export function careProvider(view: () => CareView = realCareView, seen: SeenStore = realSeen): AttentionProvider {
  return {
    id: "care", prefix: "care.",
    collect: () => {
      const v = view();
      if (!v.sampled) return [];
      const out: AttentionProblem[] = [];
      const hardware = open("Open Hardware", "hardware");
      for (const alert of v.alerts) {
        const label = v.sensors.find((s) => s.id === alert.sensor_id)?.label ?? "A sensor";
        out.push({ code: `care.alert.${slug(alert.sensor_id)}`, severity: alert.level === "critical" ? "critical" : "warning", title: alert.level === "critical" ? `${label} is at its limit` : `${label} is high`, text: alert.message, cause: "The reading is past the limit the computer's maker or the Stack set for this sensor.", fix: hardware, ...(alert.level === "warning" ? { snoozable: true } : {}) });
      }
      const hottest = Math.max(0, ...v.sensors.filter((s) => s.kind === "temperature" && s.value !== null).map((s) => s.value as number));
      if (hottest >= FAN_STOPPED_HOT_C) for (const fan of v.sensors.filter((s) => s.kind === "fan_speed" && s.value === 0)) out.push({ code: `care.fan-stopped.${slug(fan.id)}`, severity: "error", title: `${fan.label} has stopped`, text: `${fan.label} reads 0 while this computer is at ${Math.round(hottest)} degrees. Heat can slow or damage it.`, cause: "A fan that is off while the machine is hot is stuck, unplugged or failing.", fix: hardware });
      const known = seen.load();
      const present = new Set(v.devices.map((d) => d.id));
      const next = { ...known };
      for (const d of v.devices) if (d.external) next[d.id] = d.name;
      if (JSON.stringify(next) !== JSON.stringify(known)) seen.save(next);
      for (const [id, name] of Object.entries(next)) if (!present.has(id)) out.push({ code: `care.device-missing.${slug(id)}`, severity: "error", title: `${name} is not connected`, text: `${name} was here before and is gone. Check its cable and power; the Stack cannot use it until it is back.`, cause: "The device no longer shows up on the bus it was found on.", snoozable: true, fix: hardware });
      for (const c of v.controls) if (!c.held && c.value !== null && c.automatic !== null && c.value !== c.automatic) out.push({ code: `care.control-changed.${slug(c.id)}`, severity: "info", title: `${c.label} was changed`, text: `${c.label} is ${c.value}, not the automatic ${c.automatic}, and the Stack did not set it.`, cause: "Another program or a startup script changed it.", snoozable: true, fix: hardware });
      if (v.management.allowed && v.platform === "linux" && !v.management.helper_installed) out.push({ code: "care.helper-missing", severity: "warning", title: "Hardware controls cannot work yet", text: "Hardware control is switched on, but the part that applies it with administrator rights is not installed.", cause: "The root helper is missing from this computer.", snoozable: true, fix: hardware });
      return out;
    },
  };
}

// --- Notifications (NOTIFY-01) ----------------------------------------------------------------------------------------------------------
/** `notify.no-channel`: nothing outside the admin page can reach the admin yet. Snoozable; reports nothing else. */
export function notifyProvider(view: () => { channels: number } = () => ({ channels: realNotifyChannels() })): AttentionProvider {
  return {
    id: "notify", prefix: "notify.no-channel",
    collect: () => view().channels > 0 ? [] : [{ code: "notify.no-channel", severity: "info", title: "Nothing outside this page can reach you yet", text: "Nothing outside this page can reach you yet. Add Telegram, ntfy or a webhook.", cause: "No notifier besides the admin page is turned on.", fix: { label: "Add a notifier", action: "open_screen", screen: "notifications" }, snoozable: true }],
  };
}
function realNotifyChannels(): number { return listNotifiers().filter((notifier) => notifier.kind !== "bell" && notifier.enabled).length; }

export const defaultProviders = (): AttentionProvider[] => [diskProvider(), osUpdatesProvider(), stackReleaseProvider(), partsUpdatesProvider(), downloadsProvider(), settingsProvider(), egressProvider(), careProvider(), browserDisplayProvider(), notifyProvider()];
export function registerDefaultProviders(): void { for (const p of defaultProviders()) registerAttentionProvider(p); }
