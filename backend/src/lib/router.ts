// Role resolution: the `model` field is a role id or an installed model
// id; the state of a role is derived from the supervisor and never
// stored. `ready` is claimed only within READY_TTL_MS of a real request
// through the public route (the STACK-87 promise).
import { roleDisabledReason } from "@/lib/roleSwitches";
import { ROLE_IDS, MODE_FOLLOWER_ROLES, READY_TTL_MS, type RoleId, type RoleState, type RoleStateRecord, HEAVY_ROLE } from "@/roles";
import { identityHeaders } from "@/lib/identity";
import { getModel, isModelSelectable } from "@/lib/modelStore";
import { codingCannotFitReason, getRoleStatus, identityCheck, lastRealRequestAt, processRoleFor, selectedModel } from "@/lib/supervisor";
import { getReducedChatState } from "@/lib/reducedChat";
import { videoRoleState } from "@/video/videoGen";
import { musicRoleStateAll } from "@/music/songEngine";
import { imageEngineActive, imageRoleState } from "@/images/imageEngine";
import { currentHomeMode, homeModeSwitching } from "@/lib/homeMode";

export interface RoleResolution { role: RoleId; modelId: string | null; }

export class UnknownRoleError extends Error {
  readonly modelField: string;
  constructor(modelField: string) {
    super(`Unknown role or model '${modelField}'. Choose one of: ${ROLE_IDS.join(", ")}`);
    this.name = "UnknownRoleError";
    this.modelField = modelField;
  }
}

export class UnverifiedModelError extends Error {
  readonly modelId: string;
  readonly missing: string[];
  constructor(modelId: string, missing: string[]) {
    super(`Model '${modelId}' is not selectable until its checksum and licence are verified.`);
    this.name = "UnverifiedModelError";
    this.modelId = modelId;
    this.missing = missing;
  }
}

export function resolveRole(modelField: string): RoleResolution {
  if (ROLE_IDS.includes(modelField as RoleId)) return { role: modelField as RoleId, modelId: null };
  const model = getModel(modelField);
  if (!model) throw new UnknownRoleError(modelField);
  if (!isModelSelectable(model)) throw new UnverifiedModelError(modelField, [
    ...(!model.sha256 ? ["sha256"] : []),
    ...(!model.licence ? ["licence"] : []),
    ...(!model.verifiedAt ? ["verifiedAt"] : []),
  ]);
  const role = model.roles[0];
  if (!role || !ROLE_IDS.includes(role)) throw new UnknownRoleError(modelField);
  return { role, modelId: model.id };
}

function flatState(role: RoleId): RoleState {
  const status = getRoleStatus(role);
  if (status.state === "loading") return "loaded";
  if (status.state === "busy") return "ready";
  if (status.state === "stopped") return "installed";
  if (status.state === "offline") return "offline";
  // A role the Stack does not spawn (wakeword, the speech roles before
  // STACK-94) is installed when a verified model for it is on disk.
  if (status.state === "notInstalled" && selectedModel(processRoleFor(role))) return "installed";
  return status.state;
}

export function resolveRoleState(role: RoleId): RoleStateRecord {
  const switchedOff = roleDisabledReason(role);
  if (switchedOff) return { state: "offline", since: new Date().toISOString(), reason: switchedOff, cause: "disabled" };
  if (homeModeSwitching() && MODE_FOLLOWER_ROLES.includes(role)) return { state: "loaded", since: new Date().toISOString(), cause: "mode_change" };
  const reduced = getReducedChatState();
  if ((reduced === "entering" || reduced === "leaving") && MODE_FOLLOWER_ROLES.includes(role)) return { state: "loaded", since: new Date().toISOString(), cause: "mode_change" };
  if (reduced === "reduced" && MODE_FOLLOWER_ROLES.includes(role)) {
    const flat = flatState(role);
    if (flat === "ready") return { state: "ready", since: new Date().toISOString(), cause: "tier_reduced" };
  }
  // The video role has no process the supervisor spawns: its worker lives in the video service.
  if (role === "video") return videoRoleState();
  // The music role likewise: its worker lives in the music service.
  if (role === "music") return musicRoleStateAll();
  // The image role runs on the picture worker when its weights are installed (IMGGEN-STACK-01); otherwise on the supervised ComfyUI.
  if (role === "image" && imageEngineActive()) return imageRoleState();
  const flat = flatState(role);
  const now = new Date().toISOString();
  if (flat === "ready") {
    const last = lastRealRequestAt(role);
    if (last === null || Date.now() - last > READY_TTL_MS) return { state: "loaded", since: now, reason: "No request through the public route in the last hour." };
    const identity = identityCheck(role);
    if (!identity.ok) return { state: "loaded", since: now, reason: identity.reason ?? "The engine's identity is not the expected one." };
    return { state: "ready", since: now, checkedAt: new Date(last).toISOString() };
  }
  if (flat === "offline") return { state: "offline", since: now, reason: getRoleStatus(role).reason ?? "The engine is unavailable." };
  // The coding model is on disk but cannot load now (it would not fit): said on the role, with what to do.
  if (flat === "installed" && role === HEAVY_ROLE) { const reason = codingCannotFitReason(); if (reason) return { state: "installed", since: now, reason }; }
  return { state: flat, since: now };
}

export function noEngineResponse(role: RoleId, reason?: string) {
  const state = resolveRoleState(role);
  return {
    status: 503 as const,
    body: { error: `No engine is ready for role '${role}'.`, role, state: state.state, offline_reason: reason ?? state.reason ?? `No engine is bound to ${role} on this machine.` },
    headers: identityHeaders(null),
  };
}
