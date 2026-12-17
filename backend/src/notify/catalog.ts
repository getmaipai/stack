// The notification catalog (NOTIFY-01, plan stack-notifications-2026-12-01,
// section 1): one declaration of every event this Stack can notify its
// operator about. State-like conditions name a health code prefix from the
// attention registry; one-shot facts name a feed event id. Each entry names
// exactly one source, so an update is never announced twice. The catch-all
// `health.other` covers any open item at error or critical that no entry
// names, so a new source never goes silent.
//
// Note on ids: the spec catalog id grammar (StackNotificationCatalogId)
// allows a hyphen only after the first dot, so the plan's
// `os-updates.security` is declared as `os.updates.security` here while its
// health code prefix stays `os-updates.`.
import type { StackNotificationCatalogEntry } from "@maipai/spec/stack/ts/stack-notification-catalog-entry.js";
import type { HealthSeverity } from "@/lib/health";

export const NOTIFICATION_CATALOG: StackNotificationCatalogEntry[] = [
  {
    id: "disk.full",
    source: { type: "health", match: "disk-full" },
    // Follows the item's own severity; today disk-full raises as warning.
    level: "time_sensitive",
    audience: "operator",
    template: "The disk is nearly full. Free space or add a drive before downloads and new pictures fail.",
    actions: [{ label: "Free space", kind: "open_screen", screen: "models" }],
    group: "storage",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "engine.down",
    source: { type: "health", match: "engine.crashed." },
    level: "immediate",
    audience: "operator",
    template: "The {role} engine crashed and stopped answering. Restart it from the Engines page and watch it come back.",
    actions: [{ label: "Open Engines", kind: "open_screen", screen: "engines" }],
    group: "engines",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "engine.healed",
    source: { type: "event", match: "engine.healed" },
    level: "passive",
    audience: "operator",
    template: "The {role} engine restarted on its own and answers again. Nothing needed from you.",
    actions: [{ label: "Open Engines", kind: "open_screen", screen: "engines" }],
    group: "engines",
    default_on: false,
    repeat: "never",
    resolves: false,
  },
  {
    id: "update.available",
    source: { type: "health", match: "updates-available." },
    level: "passive",
    audience: "operator",
    template: "A newer engine or model build is ready to install. Install it from the Updates page when convenient.",
    actions: [{ label: "Open Updates", kind: "open_screen", screen: "updates" }],
    group: "updates",
    default_on: true,
    repeat: "daily",
    resolves: true,
  },
  {
    id: "update.failed",
    source: { type: "event", match: "update.failed" },
    level: "immediate",
    audience: "operator",
    template: "An update failed and the Stack stayed on the version it had. Read why on the Stack version page and retry.",
    actions: [{ label: "Open Stack version", kind: "open_screen", screen: "stack-version" }],
    group: "updates",
    default_on: true,
    repeat: "never",
    resolves: false,
  },
  {
    id: "browser.needs_person",
    source: { type: "event", match: "browser.needs_person" },
    level: "time_sensitive",
    audience: "operator",
    template: "The hosted browser needs you on {host}. Open the browser page and finish the sign-in or check by hand.",
    actions: [{ label: "Open browser", kind: "open_screen", screen: "browser" }],
    group: "browser",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "memory.critical",
    source: { type: "health", match: "memory-critical" },
    level: "immediate",
    audience: "operator",
    template: "Memory is critically low. Close what you can or move work to another machine before engines start failing.",
    actions: [{ label: "Open Resources", kind: "open_screen", screen: "resources" }],
    group: "system",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "download.failed",
    source: { type: "health", match: "downloads." },
    level: "time_sensitive",
    audience: "operator",
    template: "A download is waiting or has stalled. Open Downloads, read why, and retry or paste a token.",
    actions: [{ label: "Open Downloads", kind: "open_screen", screen: "downloads" }],
    group: "updates",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "hardware.alert",
    source: { type: "health", match: "care." },
    level: "immediate",
    audience: "operator",
    template: "A hardware reading left its safe range. Check fans, temperatures and cables on the Hardware page.",
    actions: [{ label: "Open Hardware", kind: "open_screen", screen: "hardware" }],
    group: "hardware",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "os.updates.security",
    source: { type: "health", match: "os-updates." },
    level: "time_sensitive",
    audience: "operator",
    template: "Security updates are waiting for this computer. Install them from the Computer updates page.",
    actions: [{ label: "Open Computer updates", kind: "open_screen", screen: "os-updates" }],
    group: "updates",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "network.route-down",
    source: { type: "health", match: "egress-route.down." },
    level: "immediate",
    audience: "operator",
    template: "The route {name} is down, so traffic that uses it is refused on purpose. Check the proxy on the Connections page.",
    actions: [{ label: "Open Network routes", kind: "open_screen", screen: "connections" }],
    group: "network",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "notify.notifier-failing",
    source: { type: "health", match: "notify.notifier-failing." },
    level: "time_sensitive",
    audience: "operator",
    template: "Notifier {name} failed three sends in a row. Check its settings on the Notifications page or pause it.",
    actions: [{ label: "Open Health", kind: "open_screen", screen: "health" }],
    group: "system",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "notify.no-channel",
    source: { type: "health", match: "notify.no-channel" },
    level: "passive",
    audience: "operator",
    template: "Nothing outside this page can reach you yet. Add Telegram, ntfy or a webhook.",
    actions: [{ label: "Open Connections", kind: "open_screen", screen: "connections" }],
    group: "system",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  // HOME-KEEPER-01: the Home on this computer, read from the Home keeper's status file (lib/homeKeeperWatch.ts).
  {
    id: "home.down",
    source: { type: "health", match: "home-keeper.down" },
    level: "immediate",
    audience: "operator",
    template: "MaiPai Home stopped answering. The Home keeper is repairing it.",
    actions: [{ label: "Open Health", kind: "open_screen", screen: "health" }],
    group: "system",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    id: "home.needs_you",
    source: { type: "health", match: "home-keeper.needs-you" },
    level: "immediate",
    audience: "operator",
    template: "MaiPai Home could not be repaired. Nothing was deleted. Open the Health page for the steps.",
    actions: [{ label: "Open Health", kind: "open_screen", screen: "health" }],
    group: "system",
    default_on: true,
    repeat: "never",
    resolves: false,
  },
  {
    id: "home.keeper_silent",
    source: { type: "health", match: "home-keeper.silent" },
    level: "time_sensitive",
    audience: "operator",
    template: "The Home keeper is not running, so nothing is watching whether Home stays up. Run the Home installer again.",
    actions: [{ label: "Open Health", kind: "open_screen", screen: "health" }],
    group: "system",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
  {
    // The catch-all: any open Health item at error or critical that no other
    // entry names. Its own match string never matches a real code; lookup
    // falls here by severity, not by prefix.
    id: "health.other",
    source: { type: "health", match: "health.other" },
    level: "immediate",
    audience: "operator",
    template: "A problem appeared that this Stack has no message for yet. Open the Health page and read the item.",
    actions: [{ label: "Open Health", kind: "open_screen", screen: "health" }],
    group: "system",
    default_on: true,
    repeat: "never",
    resolves: true,
  },
];

/** The catalog level a health severity maps to: critical and error are
 * immediate, warning is time_sensitive, info is passive. */
export function catalogLevelForSeverity(severity: HealthSeverity): StackNotificationLevelOf {
  if (severity === "critical" || severity === "error") return "immediate";
  if (severity === "warning") return "time_sensitive";
  return "passive";
}
type StackNotificationLevelOf = StackNotificationCatalogEntry["level"];

/** The catalog entry whose health prefix matches this code, longest prefix
 * wins. With a severity given, an unmatched code at error or critical falls
 * to the catch-all `health.other`; warnings and info need an entry. */
export function matchHealthCode(code: string, severity?: HealthSeverity): StackNotificationCatalogEntry | null {
  let best: StackNotificationCatalogEntry | null = null;
  for (const entry of NOTIFICATION_CATALOG) {
    if (entry.source.type !== "health") continue;
    if (!code.startsWith(entry.source.match)) continue;
    if (best === null || entry.source.match.length > best.source.match.length) best = entry;
  }
  if (best !== null) return best;
  if (severity === "error" || severity === "critical") {
    return NOTIFICATION_CATALOG.find((entry) => entry.id === "health.other") ?? null;
  }
  return null;
}

/** The catalog entry that declares this feed event id, if any. */
export function entryForEvent(id: string): StackNotificationCatalogEntry | null {
  return NOTIFICATION_CATALOG.find((entry) => entry.source.type === "event" && entry.source.match === id) ?? null;
}

/** The setting key that switches one catalog entry on or off. Setting keys allow no hyphen, so one becomes an underscore. */
export function eventSettingKey(entryId: string): string {
  return `stack.notify.event.${entryId.replace(/-/g, "_")}`;
}
