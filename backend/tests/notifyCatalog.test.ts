// NOTIFY-01 S1: the event catalog. Every entry parses with the spec schema,
// ids and screens are real, templates are lint-clean, source matching works,
// and docs/notifications.md cannot drift from src/notify/catalog.ts.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StackNotificationCatalogEntry } from "@maipai/spec/stack/ts/stack-notification-catalog-entry.js";
import { NOTIFICATION_CATALOG, catalogLevelForSeverity, entryForEvent, matchHealthCode } from "@/notify/catalog";
import { renderNotificationsDoc } from "../scripts/gen-notifications-doc";

const SCREENS_PATH = join(import.meta.dir, "..", "node_modules", "@maipai", "spec", "stack", "screens.json");
const SCREEN_IDS: string[] = (JSON.parse(readFileSync(SCREENS_PATH, "utf8")) as { screens: { id: string }[] }).screens.map((s) => s.id);

test("every entry parses with the spec schema", () => {
  for (const entry of NOTIFICATION_CATALOG) {
    const result = StackNotificationCatalogEntry.safeParse(entry);
    expect(result.success, `${entry.id}: ${result.success ? "" : JSON.stringify(result.error.issues)}`).toBe(true);
  }
});

test("the plan's entries are all present, plus the catch-all", () => {
  const ids = NOTIFICATION_CATALOG.map((entry) => entry.id);
  // The spec catalog id grammar has no hyphen before the first dot, so the
  // plan's `os-updates.security` is declared as `os.updates.security`.
  expect(ids).toEqual(["disk.full", "engine.down", "engine.healed", "update.available", "update.failed", "browser.needs_person", "memory.critical", "download.failed", "hardware.alert", "os.updates.security", "network.route-down", "notify.notifier-failing", "notify.no-channel", "home.down", "home.needs_you", "home.keeper_silent", "health.other"]);
  expect(new Set(ids).size).toBe(ids.length);
  const other = NOTIFICATION_CATALOG.find((entry) => entry.id === "health.other")!;
  expect(other.default_on).toBe(true);
  expect(other.level).toBe("immediate");
});

test("templates are under 200 characters, carry no em dash, and every open_screen id is real", () => {
  for (const entry of NOTIFICATION_CATALOG) {
    expect(entry.template.length, entry.id).toBeLessThan(200);
    expect(entry.template.includes("\u2014"), entry.id).toBe(false);
    // An action present, per the plan's text lint.
    expect(entry.actions.length, entry.id).toBeGreaterThan(0);
    for (const action of entry.actions) {
      if (action.kind === "open_screen") expect(SCREEN_IDS, `${entry.id} opens ${action.screen}`).toContain(action.screen!);
    }
  }
});

test("matchHealthCode resolves exact codes and prefixes", () => {
  expect(matchHealthCode("disk-full")?.id).toBe("disk.full");
  expect(matchHealthCode("engine.crashed.chat")?.id).toBe("engine.down");
  expect(matchHealthCode("downloads.stalled")?.id).toBe("download.failed");
  expect(matchHealthCode("care.fan-stopped.fan-1")?.id).toBe("hardware.alert");
  expect(matchHealthCode("egress-route.down.home-proxy")?.id).toBe("network.route-down");
  expect(matchHealthCode("notify.notifier-failing.telegram-office")?.id).toBe("notify.notifier-failing");
});

test("an unknown code falls to health.other only at error or critical", () => {
  expect(matchHealthCode("brand-new.problem", "error")?.id).toBe("health.other");
  expect(matchHealthCode("brand-new.problem", "critical")?.id).toBe("health.other");
  expect(matchHealthCode("brand-new.problem", "warning")).toBe(null);
  expect(matchHealthCode("brand-new.problem", "info")).toBe(null);
  expect(matchHealthCode("brand-new.problem")).toBe(null);
});

test("entryForEvent resolves event sources and ignores health sources", () => {
  expect(entryForEvent("browser.needs_person")?.id).toBe("browser.needs_person");
  expect(entryForEvent("update.failed")?.id).toBe("update.failed");
  expect(entryForEvent("engine.healed")?.id).toBe("engine.healed");
  expect(entryForEvent("health.changed")).toBe(null);
});

test("catalogLevelForSeverity maps severities the way the plan says", () => {
  expect(catalogLevelForSeverity("critical")).toBe("immediate");
  expect(catalogLevelForSeverity("error")).toBe("immediate");
  expect(catalogLevelForSeverity("warning")).toBe("time_sensitive");
  expect(catalogLevelForSeverity("info")).toBe("passive");
});

test("docs/notifications.md matches the generated text (drift check)", () => {
  const committed = readFileSync(join(import.meta.dir, "..", "..", "docs", "notifications.md"), "utf8");
  expect(committed).toBe(renderNotificationsDoc());
});
