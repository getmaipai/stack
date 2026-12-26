// The problem list with one fix per item, and the three actions Home
// calls on an item: fix (the Stack runs the repair), resolve, ignore.
import { createRoute, z } from "@hono/zod-openapi";
import { componentIdOfFailureCode, startComponentInstall } from "@/lib/components";
import { apiRouter, ErrorSchema, idParamSchema } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { ignore, list as listHealth, resolve } from "@/lib/health";
import { snoozeAttention, sweepAttention, withSnooze } from "@/lib/attention";
import { chatEngine, getProcess, restartRole, runningEngine, stopRole, unloadAllRoles } from "@/lib/supervisor";
import { ENGINE_BINARIES, engineRole, selectEngineBinary } from "@/lib/engineCatalog";
import { rollbackEngine, currentEngine, engineOfFailedSwap, previousEngine } from "@/updates/engines";
import { ROLE_IDS, type RoleId, HEAVY_ROLE, PRIMARY_ROLE } from "@/roles";
import { ensureEngine } from "@/lib/engineInstall";
import { detectHardware } from "@/lib/hardware";
import { DDGS_HEALTH_CODE, ddgsSupervisor } from "@/search/ddgsSidecar";
import { applyModelUpdate } from "@/updates/models";

import { HealthItem as HealthItemSchema } from "@maipai/spec/stack/ts/health-item.js";

const ENGINE_FRIENDLY_NAMES: Record<string, string> = { "gguf-parser": "model size checker" };
export function installedText(name: string): string {
  return `The ${ENGINE_FRIENDLY_NAMES[name] ?? name} was installed.`;
}

const snoozeRoute = createRoute({ method: "post", path: "/{code}/snooze", tags: ["Health"], summary: "Hide a snoozable item for a day", request: { params: idParamSchema("code") }, responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.literal(true) }) } }, description: "Hidden for a day; it returns by itself if the condition is still there." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown item or it cannot be snoozed." } } });
const listRoute = createRoute({ method: "get", path: "/", tags: ["Health"], summary: "Active health items", responses: { 200: { content: { "application/json": { schema: z.object({ health: z.array(HealthItemSchema) }) } }, description: "Open problems, each with at most one fix." } } });
const fixRoute = createRoute({ method: "post", path: "/{code}/fix", tags: ["Health"], summary: "Run a health item's fix", request: { params: idParamSchema("code") }, responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.boolean(), result: z.string() }) } }, description: "What the fix did." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown item or no fix." } } });
const actionRoute = (action: "resolve" | "ignore") => createRoute({ method: "post", path: `/{code}/${action}`, tags: ["Health"], summary: `${action[0]!.toUpperCase()}${action.slice(1)} a health item`, request: { params: idParamSchema("code") }, responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.literal(true) }) } }, description: "Done." }, 404: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown item." } } });

function roleFromCode(code: string): RoleId {
  const suffix = code.split(".").at(-1) ?? "";
  return ROLE_IDS.includes(suffix as RoleId) ? (suffix as RoleId) : PRIMARY_ROLE;
}

import { DRIVE_HEALTH_PREFIX, repairDrive } from "@/lib/driveRemount";
import { MANAGED_PYTHON_HEALTH_CODE, repairManagedPython } from "@/lib/managedPython";

export async function runFix(code: string): Promise<{ ok: boolean; result: string } | null> {
  const item = listHealth().find((candidate) => candidate.code === code);
  if (!item?.fix) return null;
  const role = roleFromCode(code);
  switch (item.fix.action) {
    case "restart_engine": { await restartRole(role, "repairs-restart-engine"); try { await getProcess(role); } catch (error) { return { ok: false, result: (error as Error).message }; } resolve(code); return { ok: true, result: `The ${role} engine was restarted.` }; }
    case "free_memory": { await unloadAllRoles("Unloaded to free memory.", "free-memory"); resolve(code); return { ok: true, result: "Every engine was unloaded to free memory; the next request starts what it needs." }; }
    case "rollback_update": {
      // The engine the failed swap names rolls back; the chat role is
      // drained and restarted only when that engine is the one it runs.
      const engine = engineOfFailedSwap(code);
      const previous = previousEngine(engine);
      if (!previous) return { ok: false, result: "No previous build is recorded to roll back to." };
      const runsChat = engineRole(engine) === PRIMARY_ROLE && chatEngine() === engine;
      // The coding engine is on demand: drained, and the next coding request starts the build the link now names.
      const runsCoding = engineRole(engine) === HEAVY_ROLE && runningEngine(HEAVY_ROLE) === engine;
      if (runsChat) await stopRole(PRIMARY_ROLE, "Draining for a rollback.", "rollback-drain");
      if (runsCoding) await stopRole(HEAVY_ROLE, "Draining for a rollback.", "rollback-drain");
      await rollbackEngine(engine, previous);
      if (runsChat) await restartRole(PRIMARY_ROLE, "health-action");
      resolve(code);
      return { ok: true, result: `Rolled back ${engine} to ${currentEngine(engine) ?? previous}.` };
    }
    case "reinstall_engine": {
      const marker = "engine-missing.";
      const name = code.includes(marker) ? code.slice(code.indexOf(marker) + marker.length) : "";
      if (!ENGINE_BINARIES.some((pin) => pin.name === name)) return { ok: false, result: "This repair does not name a pinned engine." };
      try {
        const pin = selectEngineBinary(await detectHardware(), name);
        if (!pin) return { ok: false, result: "No pinned build exists for this computer." };
        await ensureEngine(pin, () => {}, { activate: true });
        resolve(code);
        return { ok: true, result: installedText(name) };
      } catch (error) { return { ok: false, result: (error as Error).message }; }
    }
    case "retry_download": {
      if (code.startsWith("update-failed.")) {
        const id = code.slice("update-failed.".length);
        const result = await applyModelUpdate(id);
        return result.applied ? { ok: true, result: `Updated ${id} to ${result.revision}.` } : { ok: false, result: result.reason };
      }
      const componentId = componentIdOfFailureCode(code);
      if (componentId) {
        try { await startComponentInstall(componentId); return { ok: true, result: "The install started again; this item clears when it finishes." }; }
        catch (error) { return { ok: false, result: error instanceof Error ? error.message : String(error) }; }
      }
      if (code.startsWith(DRIVE_HEALTH_PREFIX)) return repairDrive(code);
      if (code === MANAGED_PYTHON_HEALTH_CODE) { const { remaining } = await repairManagedPython(); if (remaining === 0) return { ok: true, result: "The engines' shared Python is back." }; return { ok: false, result: "The Python download did not finish; check this computer's internet connection." }; }
      if (code !== DDGS_HEALTH_CODE) return { ok: false, result: "This repair needs the matching engine or model installer; reinstall from Home's Engines page." };
      ddgsSupervisor.retryNow();
      return { ok: true, result: "The search service is being built or restarted again; this item clears when it answers." };
    }
    default: return { ok: false, result: "This repair needs the matching engine or model installer; reinstall from Home's Engines page." };
  }
}

export const healthRoutes = apiRouter<AppEnv>();
healthRoutes.openapi(listRoute, async (c) => { await sweepAttention(); return c.json({ health: withSnooze(listHealth()) }, 200); });
healthRoutes.openapi(snoozeRoute, (c) => snoozeAttention(c.req.valid("param").code) ? c.json({ ok: true as const }, 200) : c.json({ error: "Unknown item, or it cannot be snoozed." }, 404));
healthRoutes.openapi(fixRoute, async (c) => { const result = await runFix(c.req.valid("param").code); return result ? c.json(result, 200) : c.json({ error: "Unknown health item or no fix." }, 404); });
for (const action of ["resolve", "ignore"] as const) healthRoutes.openapi(actionRoute(action), (c) => { const code = c.req.valid("param").code; return (action === "resolve" ? resolve(code) : ignore(code)) ? c.json({ ok: true as const }, 200) : c.json({ error: "Unknown health item. Use a code listed by GET /stack/v1/health." }, 404); });
