// COACH-PROFILE-01: the coding feature's Boost and Max levels as one shared memory hold in the governor. Every holder (a tool's
// lease, a pinned level) names a level, never a byte count; the hold sits at the highest level anyone asks for and goes when the
// last holder does. Standard holds nothing, so it never appears here. The governor does the arithmetic (fitCodingHold).
import { admit, codingBoostBytes, codingHoldId, fitCodingHold, GovernorRules, queuePosition, release, setCodingLevel, setCodingModeActive, withdraw, type AdmissionCaller, type GovernorHandle } from "@/lib/governor";
import { reclaimDefaultDeps, runReclaim, type ReclaimDeps } from "@/lib/reclaim";
import type { LevelApplier, MaxSwitch } from "@/lib/featureModes";

export type CodingLevel = "boost" | "max";
export const NO_CODING_LEVEL_REASON = "This computer has no coding model, so the coding feature has no Boost or Max here. Use Standard.";

const holders = new Map<string, CodingLevel>();
type Hold = { id: string; handle?: GovernorHandle; admitted: Promise<void> };
let hold: Hold | null = null;
let sequence = 0;
let chain: Promise<unknown> = Promise.resolve();
let testReclaim: ReclaimDeps | null = null;

export function __setCodingReclaimForTests(deps: ReclaimDeps | null): void { testReclaim = deps; }
export function __resetCodingTiersForTests(): void { holders.clear(); hold = null; testReclaim = null; chain = Promise.resolve(); setCodingModeActive(false); }

const wanted = (): CodingLevel => ([...holders.values()].includes("max") ? "max" : "boost");
const syncMode = (): void => { setCodingModeActive(hold?.handle !== undefined); };
/** One change at a time, so two holders arriving together never make two holds. */
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = chain.then(work, work);
  chain = next.catch(() => {});
  return next;
}

/** Max unloads the idle models the Stack loaded itself, without the pool's grace; never the coding engine. */
async function unloadIdle(): Promise<void> {
  const deps = testReclaim ?? await reclaimDefaultDeps();
  await runReclaim({ ...deps, busy: (id) => id === "coding" || deps.busy(id), now: () => Date.now() + GovernorRules.warmEvictionGraceMs });
}

/** Brings the governor's hold in line with the holders. Returns the reason when the governor refuses it. */
async function ensure(caller: AdmissionCaller): Promise<string | null> {
  if (holders.size === 0) return null;
  const level = wanted();
  if (level === "max") await unloadIdle();
  if (holders.size === 0) return null;
  if (hold?.handle && fitCodingHold(hold.id) === null) hold = null; // the ledger was cleared (the Stack was paused)
  if (!hold) {
    const boost = codingBoostBytes();
    if (boost === null) return NO_CODING_LEVEL_REASON;
    const id = codingHoldId(++sequence);
    const answer = await admit({ id, kind: "generator", requestedBytes: boost, codingLevel: level, caller });
    if ("refused" in answer) return answer.reason;
    const mine: Hold = { id, admitted: Promise.resolve() };
    hold = mine;
    if ("queued" in answer) {
      mine.admitted = answer.admitted.then((result) => {
        if ("refused" in result) { if (hold === mine) hold = null; return; }
        if (hold !== mine) { release(result); return; }
        mine.handle = result; fitCodingHold(id); syncMode();
      });
    } else mine.handle = answer;
  }
  setCodingLevel(hold.id, wanted());
  fitCodingHold(hold.id);
  syncMode();
  return null;
}

export function holdCoding(holder: string, level: CodingLevel, caller: AdmissionCaller): Promise<{ ok: true } | { ok: false; reason: string }> {
  return serial(async () => {
    holders.set(holder, level);
    const reason = await ensure(caller);
    if (reason === null) return { ok: true as const };
    holders.delete(holder);
    return { ok: false as const, reason };
  });
}

export function dropCoding(holder: string): void {
  if (!holders.delete(holder) || !hold) return;
  if (holders.size === 0) {
    const gone = hold;
    hold = null;
    if (gone.handle) release(gone.handle); else withdraw(gone.id);
  } else {
    setCodingLevel(hold.id, wanted());
    fitCodingHold(hold.id);
  }
  syncMode();
}

/** A look at the hold: resized to what can be spared now, Max taken again once another Max job has left the window. */
export function refreshCoding(): Promise<void> { return serial(async () => { await ensure("dev"); }); }
export function codingAdmitted(): Promise<void> { return hold?.admitted ?? Promise.resolve(); }
export function codingHoldState(): { admitted: boolean; position: number | null; bytes: number } {
  if (!hold?.handle) return { admitted: false, position: hold ? queuePosition(hold.id) : null, bytes: 0 };
  return { admitted: true, position: null, bytes: fitCodingHold(hold.id) ?? 0 };
}

const PIN = "pin";
async function pinHold(level: CodingLevel): Promise<void> {
  const held = await holdCoding(PIN, level, "household");
  if (!held.ok) throw new Error(held.reason);
}
/** What a coding pin, or the feature's Max switch, does to the machine. */
export const codingFeature: { max: MaxSwitch; boost: LevelApplier } = {
  max: { toMax: () => pinHold("max"), toNormal: () => dropCoding(PIN) },
  boost: { apply: () => pinHold("boost"), clear: () => dropCoding(PIN) },
};
