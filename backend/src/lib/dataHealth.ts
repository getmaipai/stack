// DATA-LOCATION-STACK: a class folder that is not the recorded one (its
// drive unplugged, the folder moved by hand) raises one health item per
// class, and the item resolves when the folder is back. A 30-second watch
// checks again, so a drive plugged back in is used without a restart and one
// pulled mid-run is blocked (never created again, see lib/classGuard.ts).
import { setBlockedClassFolders } from "@/lib/classGuard";
import { dataClassById } from "@/lib/dataClasses";
import { checkStackClasses, type ClassStatus, type StackLocations } from "@/lib/dataRecord";
import { raise as raiseHealth, resolve as resolveHealth, type HealthInput } from "@/lib/health";

export const missingClassCode = (classId: string): string => `storage.missing.${classId}`;

const REASONS: Record<string, string> = {
  "missing-folder": "The folder is not there: the drive it is on may be unplugged or asleep.",
  "missing-marker": "The folder is there but has no MaiPai marker, so it may not be the right folder.",
  unreadable: "The folder's MaiPai marker cannot be read.",
  "other-household": "The folder belongs to another MaiPai install.",
  "wrong-class": "The folder holds a different kind of MaiPai data.",
  retired: "The folder is an old copy left behind by a move.",
  "wrong-generation": "The folder is an older copy than the one the Stack recorded.",
};

export interface ClassHealthDeps {
  raise?: (input: HealthInput) => unknown;
  resolve?: (code: string) => unknown;
}

/** Raises an item for every class that is not usable and resolves the rest. Also refreshes the blocked folders. */
export function syncClassHealth(statuses: ClassStatus[], deps: ClassHealthDeps = {}): void {
  const raise = deps.raise ?? raiseHealth, resolve = deps.resolve ?? resolveHealth;
  setBlockedClassFolders(statuses.filter((s) => !s.ok && dataClassById(s.id).whenMissing !== "hold").map((s) => ({ classId: s.id, path: s.path, reason: s.reason ?? "unavailable" })));
  for (const status of statuses) {
    const code = missingClassCode(status.id);
    if (status.ok) { resolve(code); continue; }
    const cls = dataClassById(status.id);
    const cause = REASONS[status.reason ?? ""] ?? "The folder cannot be used.";
    const affects = cls.whenMissing === "hold"
      ? "The Stack keeps running until it stops; it will not start again until the folder is back."
      : "What needs it is off until the folder is back. Nothing was created in its place.";
    raise({
      code,
      severity: cls.whenMissing === "hold" ? "critical" : "error",
      title: `The Stack can't find its ${cls.title.toLowerCase()} folder`,
      text: `${cls.title} should be at ${status.path}. ${cause} ${affects} Plug the drive back in or put the folder back.`,
      cause,
    });
  }
}

/** Checks every class now and keeps the health items and blocked folders in step. */
export function recheckClasses(locations: StackLocations, deps: ClassHealthDeps = {}): ClassStatus[] {
  const statuses = checkStackClasses(locations);
  syncClassHealth(statuses, deps);
  return statuses;
}

export function startClassWatch(locations: StackLocations, intervalMs = 30_000): () => void {
  const timer = setInterval(() => { try { recheckClasses(locations); } catch (error) { console.log(`Could not check the Stack's data folders: ${error instanceof Error ? error.message : error}`); } }, intervalMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}
