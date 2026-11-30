// The three "as data" routes Home renders: the outbound rows for its
// privacy page, the precious state for its backup, and the storage sweep
// it schedules. Plus the diagnostics bundle for its support flow.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { PRIVACY_ROWS, PrivacyRowSchema } from "@/lib/privacy";
import { dataDir, keysDir, stackDbPath } from "@/lib/paths";
import { engineRoot, modelsRoot } from "@/lib/store/layout";
import { pruneUnreferenced } from "@/lib/store/manifests";
import { runSweeps } from "@/lib/sweeps";
import { diagnosticsBundle } from "@/lib/diagnostics";
import { DeclarationError, declareFolders, measureDeclaredNow } from "@/lib/declaredFolders";
import { storageUsage } from "@/lib/storageUsage";
import { PreciousState } from "@maipai/spec/stack/ts/precious-state.js";
import { clearOutsideCache, planCaches } from "@/lib/cacheGuard";

export function preciousState(): PreciousState {
  return PreciousState.parse({
    data_dir: dataDir,
    paths: [
      { path: stackDbPath, mode: "include" as const, what: "The Stack's state", why: "Settings values, model provenance, measured peaks and open health items live here and nowhere else. It also holds saved browser sign-ins (encrypted with a key in the keys folder), so keep a backup of it encrypted too." },
      { path: keysDir, mode: "include" as const, what: "Keys", why: "Small and not recoverable from anywhere else." },
      { path: modelsRoot, mode: "exclude" as const, what: "Model files", why: "Rebuilt from their pins: every file is downloaded again and verified by checksum." },
      { path: engineRoot, mode: "exclude" as const, what: "Engine builds", why: "Rebuilt from their pins on the next install." },
    ],
  });
}

const privacyRoute = createRoute({ method: "get", path: "/privacy", tags: ["Declarations"], summary: "The Stack's outbound endpoints, as rows for Home's privacy page", responses: { 200: { content: { "application/json": { schema: z.object({ rows: z.array(PrivacyRowSchema) }) } }, description: "What leaves the house, when, what it carries, who receives it." } } });
const backupRoute = createRoute({ method: "get", path: "/backup", tags: ["Declarations"], summary: "Which state is precious, for Home's backup", responses: { 200: { content: { "application/json": { schema: PreciousState } }, description: "Paths to include and to exclude, with the reason for each." } } });
const sweepRoute = createRoute({ method: "post", path: "/storage/sweep", tags: ["Declarations"], summary: "Prune orphaned blobs and run the tidy cleanup", responses: { 200: { content: { "application/json": { schema: z.object({ removed: z.array(z.string()), sweep: z.object({ reason: z.string(), removed_files: z.number().int(), freed_bytes: z.number().int(), per_sweep: z.array(z.object({ name: z.string(), removed: z.number().int(), bytes: z.number().int() })) }) }) } }, description: "Orphaned blobs removed and per-sweep cleanup totals, including tidy." } } });
const cachesRoute = createRoute({ method: "get", path: "/storage/caches", tags: ["Declarations"], summary: "Plan Stack-owned and outside cache cleanup", responses: { 200: { content: { "application/json": { schema: z.object({ owned: z.array(z.object({ path: z.string(), kind: z.enum(["tmp_leftover", "dangling_link"]), bytes: z.number(), ageHours: z.number() })), outside: z.array(z.object({ path: z.string(), bytes: z.number(), note: z.string() })), tidy: z.object({ reclaimable_bytes: z.number() }) } ) } }, description: "Cache cleanup candidates and tidy reclaimable bytes." } } });
const UsagePart = z.object({ kind: z.enum(["models", "styles", "engines", "stack_data", "app_data", "app_backups", "other"]), label: z.string(), bytes: z.number().nullable().openapi({ description: "Null when the size is unknown (still measuring, or the folder cannot be read); never zero for that." }), status: z.enum(["measuring", "measured", "partial", "not_readable"]).optional(), items: z.array(z.object({ id: z.string(), label: z.string(), bytes: z.number() })).optional() });
const UsageDrive = z.object({ id: z.string(), label: z.string(), root_path: z.string(), connected: z.boolean(), total_bytes: z.number(), free_bytes: z.number(), used_bytes: z.number(), model_bytes: z.number(), parts: z.array(UsagePart) });
const DeclaredBody = z.object({ owner: z.string().min(1).max(40), label: z.string().min(1).max(60), folders: z.array(z.object({ id: z.string().min(1).max(40), label: z.string().min(1).max(60), path: z.string().min(1), kind: z.enum(["data", "backups"]) })).max(20) });
const declareRoute = createRoute({ method: "put", path: "/storage/declared-folders", tags: ["Declarations"], summary: "A program next to the Stack (MaiPai Home) declares its data and backup folders so the Overview can show them", request: { body: { content: { "application/json": { schema: DeclaredBody } } } }, responses: { 200: { content: { "application/json": { schema: z.object({ owners: z.array(z.string()) }) } }, description: "Replaces everything this owner declared before; an empty folder list removes the owner. Sizes are measured in the background and appear on the usage route." }, 422: { content: { "application/json": { schema: z.object({ error: z.string() }) } }, description: "A path was not absolute." } } });
const usageRoute = createRoute({ method: "get", path: "/storage/usage", tags: ["Declarations"], summary: "What uses each drive: models, styles, engines, Stack data and everything else", request: { query: z.object({ refresh: z.enum(["1", "true"]).optional(), quick: z.enum(["1", "true"]).optional().describe("Skip the folder walk: models from the recorded sizes, the rest as everything else. Instant.") }) }, responses: { 200: { content: { "application/json": { schema: z.object({ sampled_at: z.string(), drives: z.array(UsageDrive), totals: z.object({ total_bytes: z.number(), free_bytes: z.number(), used_bytes: z.number(), model_bytes: z.number(), other_bytes: z.number() }) }) } }, description: "Per-drive space use, cached five minutes; refresh=1 measures again." } } });
const clearCacheRoute = createRoute({ method: "post", path: "/storage/caches/clear", tags: ["Declarations"], summary: "Clear an outside cache while preserving tokens and settings", request: { body: { content: { "application/json": { schema: z.object({ path: z.string() }) } } } }, responses: { 200: { content: { "application/json": { schema: z.object({ freed_bytes: z.number(), kept: z.array(z.string()), problems: z.array(z.string()) }) } }, description: "Cleared cache totals and any preserved files or errors." } } });
const diagnosticsRoute = createRoute({ method: "get", path: "/diagnostics", tags: ["Declarations"], summary: "A redacted diagnostics bundle (zip)", responses: { 200: { content: { "application/zip": { schema: z.string() } }, description: "Log tail, health, hardware, settings, versions. Nothing is sent anywhere." } } });

export const declarationRoutes = apiRouter<AppEnv>();
declarationRoutes.openapi(privacyRoute, (c) => c.json({ rows: PRIVACY_ROWS }, 200));
declarationRoutes.openapi(backupRoute, (c) => c.json(preciousState(), 200));
declarationRoutes.openapi(sweepRoute, async (c) => { const removed = pruneUnreferenced(); const sweep = await runSweeps("storage"); return c.json({ removed, sweep }, 200); });
declarationRoutes.openapi(declareRoute, (c) => {
  try { const all = declareFolders(c.req.valid("json")); void measureDeclaredNow().catch(() => undefined); return c.json({ owners: all.map((d) => d.owner) }, 200); } catch (error) { if (error instanceof DeclarationError) return c.json({ error: error.message }, 422); throw error; }
});
declarationRoutes.openapi(usageRoute, async (c) => c.json(await storageUsage(!!c.req.valid("query").refresh, !!c.req.valid("query").quick), 200));
declarationRoutes.openapi(cachesRoute, async (c) => c.json(await planCaches(), 200));
declarationRoutes.openapi(clearCacheRoute, async (c) => c.json(await clearOutsideCache(c.req.valid("json").path), 200));
declarationRoutes.openapi(diagnosticsRoute, async (c) => new Response(await diagnosticsBundle(), { status: 200, headers: { "content-type": "application/zip", "content-disposition": 'attachment; filename="maipai-stack-diagnostics.zip"' } }) as never);
