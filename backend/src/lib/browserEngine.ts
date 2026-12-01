// BROWSER-25: the library that runs the hosted browser's actions is part of what the Stack installs. Its pin, licence and
// load check live here once: docs/components.md is drawn from BROWSER_LIBRARY, and `check-browser-engine` (the compiled
// binary's own command, run by scripts/build-binary.sh and by the installer's check) proves it loads from the installed
// layout. No browser comes with it: Chromium is in the browser machine's image, and playwright-core downloads nothing.
import { chromium } from "playwright-core";
import playwrightPackage from "playwright-core/package.json";
import backendPackage from "../../package.json";

export const BROWSER_LIBRARY = { name: "playwright-core", licence: "Apache-2.0", use: "the hosted browser's click, type, select, press, scroll and page snapshot, attached to the machine's Chromium over a loopback relay (no browser download, no telemetry, no outbound call)" } as const;

export interface BrowserEngineReport { ok: boolean; name: string; version: string; pinned: string; licence: string; problems: string[] }

export function browserEngineReport(): BrowserEngineReport {
  const pinned = (backendPackage as { dependencies?: Record<string, string> }).dependencies?.[BROWSER_LIBRARY.name] ?? "";
  const loaded = playwrightPackage as { name?: string; version?: string; license?: string };
  const problems: string[] = [];
  if (typeof chromium?.connectOverCDP !== "function") problems.push("playwright-core loaded but offers no connectOverCDP.");
  if (loaded.version === undefined || loaded.version !== pinned) problems.push(`The loaded playwright-core is ${loaded.version ?? "unknown"} but backend/package.json pins ${pinned || "nothing"}.`);
  if (loaded.license !== BROWSER_LIBRARY.licence) problems.push(`The loaded playwright-core is licensed ${loaded.license ?? "unknown"}, expected ${BROWSER_LIBRARY.licence}.`);
  return { ok: problems.length === 0, name: BROWSER_LIBRARY.name, version: loaded.version ?? "unknown", pinned, licence: loaded.license ?? "unknown", problems };
}
