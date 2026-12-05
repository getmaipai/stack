// SHRINK-LADDER-01 (owner directive 2026-12-05): the Stack's hands for the governor's shrink ladder. The governor decides from
// its ledger which step a waiting job needs (lib/governor.ts, "SHRINK-LADDER-01"); this file carries each step out through the
// controls the Stack already has: the Reduced swap (the same holder-based control the Max window and Home use), unloading a
// role, and starting it again through getProcess, whose post-load check must pass before a role counts as back.
import { PRIMARY_ROLE, ROLES, type RoleId } from "@/roles";
import { setShrinkLadderActions, type LadderRestoreResult, type LadderShrinkResult, type LadderStep, type ShrinkLadderActions } from "@/lib/governor";
import { controlReducedChat, isReducedChat, reducedHolders } from "@/lib/reducedChatLease";
import { activeRequestsOf, getProcess, getRoleStatus, lastInteractiveAt, processRoleFor, unloadRole } from "@/lib/supervisor";

const PAUSE_REASON = "Paused so a waiting job fits. It comes back when the job ends.";
const OFF_REASON = "Turned off so a waiting job fits. It comes back when the job ends.";
const RUNNING_STATES = new Set(["ready", "busy", "loaded"]);

const isRole = (role: string): role is RoleId => role in ROLES;
const roleOf = (step: LadderStep): RoleId => (step.kind === "pause" && isRole(step.role) ? step.role : PRIMARY_ROLE);

async function shrink(step: LadderStep): Promise<LadderShrinkResult> {
  if (step.kind === "reduced") {
    if (isReducedChat()) return "already";
    const result = await controlReducedChat(true, "shrink-ladder").catch(() => null);
    if (!result) return "failed";
    return result.status === 200 ? "done" : result.status === 202 ? "busy" : "failed";
  }
  if (step.kind === "pause" && !isRole(step.role)) return "failed";
  const role = roleOf(step);
  // A role answered by another role's process (judge on chat's) has nothing of its own to pause.
  if (processRoleFor(role) !== role) return "already";
  if (activeRequestsOf(role) > 0) return "busy";
  if (!RUNNING_STATES.has(getRoleStatus(role).state)) return "already";
  const unloaded = await unloadRole(role, step.kind === "chat_off" ? OFF_REASON : PAUSE_REASON, "shrink-ladder").catch(() => false);
  return unloaded ? "done" : "failed";
}

async function restore(step: LadderStep): Promise<LadderRestoreResult> {
  if (step.kind === "reduced") {
    const result = await controlReducedChat(false, "shrink-ladder").catch(() => null);
    if (!result) return "failed";
    if (result.status === 202) return "busy";
    if (result.status !== 200) return "failed";
    // Another holder (Home, the Max window, the watchdog, an admin's pin) may still keep Reduced: the ladder's own hold is gone, which is its part.
    return reducedHolders().length > 0 || !isReducedChat() ? "done" : "failed";
  }
  const role = roleOf(step);
  try { await getProcess(role); } catch { return "failed"; }
  return RUNNING_STATES.has(getRoleStatus(role).state) ? "done" : "failed";
}

export const shrinkLadderActions: ShrinkLadderActions = {
  shrink,
  restore,
  busy: (role) => isRole(role) && activeRequestsOf(role) > 0,
  lastInteractiveAt: () => lastInteractiveAt(),
};

/** Called once at start (daemon.ts); safe to call again. */
export function wireShrinkLadder(): void { setShrinkLadderActions(shrinkLadderActions); }
export function unwireShrinkLadder(): void { setShrinkLadderActions(null); }
