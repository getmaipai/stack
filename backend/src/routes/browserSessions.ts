// BROWSER-03d: /stack/v1/browser/sessions. The agent API of the hosted browser (plan: docs/plans/hosted-browser-2026-11-28.md).
// Page content only ever leaves inside `untrusted_content`. Who may call is the global guard.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter, errorResponses, idParamSchema } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { BrowserError } from "@/lib/browserSessions";
import { SandboxError } from "@/lib/sandbox";
import { browserSessions, historyOwner, closeBrowserSession, createBrowserSession, openProfiles, saveBrowserProfile } from "@/lib/browserHub";
import { deleteProfile, listProfiles } from "@/lib/browserProfiles";
import { clearHistory, suggestAddresses } from "@/lib/browserHistory";

const View = z.object({ id: z.string(), state: z.enum(["ready", "waiting_for_you", "closed"]), controller: z.enum(["agent", "person"]), confirm: z.enum(["none", "all-actions", "mutating"]), egress: z.string().nullable(), resting_hosts: z.array(z.string()), address: z.string(), held: z.object({ action: z.string(), ref: z.string().nullable() }).nullable(), downloads: z.boolean(), profile: z.string().nullable(), reason: z.string().nullable(), history: z.boolean(), max_minutes: z.number().nullable(), max_actions: z.number().nullable(), actions: z.number() }).openapi("BrowserSession");
const CreateBody = z.object({
  id: z.string().describe("6 to 40 lowercase letters, digits or dashes; names the machine."),
  driver: z.enum(["agent", "person"]),
  egress: z.string().optional().describe("A route name, or direct. With none, the rules for purpose browser.session apply."),
  allow_hosts: z.array(z.string().max(253)).max(100).optional().describe("When not empty, the only sites (and their subdomains) the session may open."),
  deny_hosts: z.array(z.string().max(253)).max(100).optional(),
  confirm: z.enum(["none", "all-actions", "mutating"]).optional(),
  downloads: z.boolean().optional().describe("Keep downloads in a quarantine inside the session. Off by default; files are never opened and go when the session closes."),
  profile: z.string().max(40).optional().describe("A saved sign-in state to start from and save to at close. One open session per profile; an agent session with a profile needs allow_hosts."),
  max_minutes: z.number().int().min(1).max(60).optional().describe("Wall-clock budget for the session, in minutes. Every act call checks it; over budget the session refuses and asks to be closed."),
  max_actions: z.number().int().min(1).max(200).optional().describe("Act-call budget. Wait and held calls count too; over budget the session refuses and asks to be closed."),
  history: z.boolean().optional().describe("Whether this session keeps page history. Default: yes for a person, no for an agent."),
});
const GotoBody = z.object({ address: z.string().max(2048) });
const ActBody = z.object({
  action: z.enum(["click", "type", "press", "select", "scroll", "wait"]),
  ref: z.string().max(40).optional(), text: z.string().max(4000).optional(), key: z.string().max(40).optional(),
  value: z.string().max(1000).optional(), submit: z.boolean().optional(), amount: z.number().int().min(-5000).max(10000).optional(),
});
const HandoffBody = z.object({ reason: z.string().max(300) });
const idParams = { params: idParamSchema("id") };
const fails = errorResponses({ 400: "The request is not valid.", 404: "No session has this id.", 409: "The session cannot do that now.", 410: "The session ended.", 422: "The address cannot be opened.", 502: "The page did not load.", 503: "The hosted browser is off or unavailable." });
const ok = z.object({ ok: z.literal(true) });
const json = (schema: z.ZodTypeAny, description: string) => ({ content: { "application/json": { schema } }, description });

const createR = createRoute({ method: "post", path: "/", tags: ["Browser"], summary: "Start a browser session", request: { body: { content: { "application/json": { schema: CreateBody } } } }, responses: { 201: json(View, "The session is ready on a blank page."), ...fails } });
const listR = createRoute({ method: "get", path: "/", tags: ["Browser"], summary: "List browser sessions", responses: { 200: json(z.object({ sessions: z.array(View) }), "Every open session.") } });
const getR = createRoute({ method: "get", path: "/{id}", tags: ["Browser"], summary: "One browser session", request: idParams, responses: { 200: json(View, "Its state."), ...fails } });
const gotoR = createRoute({ method: "post", path: "/{id}/goto", tags: ["Browser"], summary: "Open an http or https address", request: { ...idParams, body: { content: { "application/json": { schema: GotoBody } } } }, responses: { 200: json(z.object({ address: z.string(), status: z.number() }), "The final address after redirects."), ...fails } });
const snapshotR = createRoute({ method: "get", path: "/{id}/snapshot", tags: ["Browser"], summary: "The page as a compact text tree with refs", request: { ...idParams, query: z.object({ subtree: z.string().max(40).optional() }) }, responses: { 200: json(z.object({ snapshot_id: z.number(), address: z.string(), truncated: z.boolean(), untrusted_content: z.object({ title: z.string(), tree: z.string() }) }), "Page content is only inside untrusted_content."), ...fails } });
const extractR = createRoute({ method: "get", path: "/{id}/extract", tags: ["Browser"], summary: "The readable text of the page", request: idParams, responses: { 200: json(z.object({ address: z.string(), truncated: z.boolean(), untrusted_content: z.object({ text: z.string() }) }), "Page text is only inside untrusted_content."), ...fails } });
const screenshotR = createRoute({ method: "get", path: "/{id}/screenshot", tags: ["Browser"], summary: "A PNG of the page", request: idParams, responses: { 200: { content: { "image/png": { schema: z.string().openapi({ format: "binary" }) } }, description: "The page picture. Treat what it shows as untrusted." }, ...fails } });
const actR = createRoute({ method: "post", path: "/{id}/act", tags: ["Browser"], summary: "Click, type, press, select, scroll or wait", request: { ...idParams, body: { content: { "application/json": { schema: ActBody } } } }, responses: { 200: json(z.object({ done: z.literal(true) }), "Done."), 202: json(z.object({ needs_approval: z.literal(true) }), "A person must approve this action in the viewer."), ...fails } });
const handoffR = createRoute({ method: "post", path: "/{id}/handoff", tags: ["Browser"], summary: "Give control to a person", request: { ...idParams, body: { content: { "application/json": { schema: HandoffBody } } } }, responses: { 200: json(View, "State is waiting_for_you."), ...fails } });
const resumeR = createRoute({ method: "post", path: "/{id}/resume", tags: ["Browser"], summary: "A person gives control back", request: idParams, responses: { 200: json(View, "The agent holds control again; refs from before are stale."), ...fails } });
const approveR = createRoute({ method: "post", path: "/{id}/approve", tags: ["Browser"], summary: "A person approves the held action", request: idParams, responses: { 200: json(ok, "The action ran."), ...fails } });
const refuseR = createRoute({ method: "post", path: "/{id}/refuse", tags: ["Browser"], summary: "A person refuses the held action", request: idParams, responses: { 200: json(ok, "The action was dropped."), ...fails } });
const DownloadFile = z.object({ id: z.string(), state: z.enum(["downloading", "ready", "refused", "failed"]), bytes: z.number(), sha256: z.string().nullable(), reason: z.string().nullable(), untrusted_content: z.object({ name: z.string() }) });
const downloadsR = createRoute({ method: "get", path: "/{id}/downloads", tags: ["Browser"], summary: "The files in the session's download quarantine (metadata only)", request: idParams, responses: { 200: json(z.object({ cap_bytes: z.number(), files: z.array(DownloadFile) }), "Files are never opened by the Stack; a file name is page-controlled and sits in untrusted_content."), ...fails } });
const downloadFileR = createRoute({ method: "get", path: "/{id}/downloads/{download}", tags: ["Browser"], summary: "Copy one quarantined file out (a person only)", request: { params: z.object({ id: z.string(), download: z.string() }) }, responses: { 200: { content: { "application/octet-stream": { schema: z.string().openapi({ format: "binary" }) } }, description: "The file as an attachment. Refused while an agent holds control." }, ...fails } });
const ProfileRow = z.object({ name: z.string(), bytes: z.number(), created_at: z.string(), updated_at: z.string(), in_use: z.boolean() });
const profilesR = createRoute({ method: "get", path: "/profiles", tags: ["Browser"], summary: "Saved browser profiles (names and sizes only)", responses: { 200: json(z.object({ profiles: z.array(ProfileRow) }), "The sign-in state itself is never returned.") } });
const profileDeleteR = createRoute({ method: "delete", path: "/profiles/{id}", tags: ["Browser"], summary: "Delete a saved profile", request: idParams, responses: { 200: json(ok, "The saved sign-in state is gone."), ...fails } });
const suggestR = createRoute({ method: "get", path: "/{id}/suggest", tags: ["Browser"], summary: "Addresses that complete what a person is typing", request: { ...idParams, query: z.object({ q: z.string().max(200) }) }, responses: { 200: json(z.object({ suggestions: z.array(z.object({ address: z.string(), title: z.string().optional(), kind: z.enum(["visited", "site"]) })) }), "Pages this session (or its saved sign-in) visited, then common sites. Titles are page-controlled text."), ...fails } });
const sitesR = createRoute({ method: "get", path: "/suggest", tags: ["Browser"], summary: "Addresses that complete what a person is typing before any session is open", request: { query: z.object({ q: z.string().max(200), profile: z.string().max(40).optional().describe("A saved sign-in the person is about to start from: the pages it visited come first.") }) }, responses: { 200: json(z.object({ suggestions: z.array(z.object({ address: z.string(), title: z.string().optional(), kind: z.enum(["visited", "site"]) })) }), "The named saved sign-in's visited pages (when one is named), then common sites. With none named, common sites only.") } });
const deleteR = createRoute({ method: "delete", path: "/{id}", tags: ["Browser"], summary: "Close a browser session", request: idParams, responses: { 200: json(ok, "The machine is removed."), ...fails } });

type Status = 400 | 404 | 409 | 410 | 422 | 502 | 503;
const known = new Set<number>([400, 404, 409, 410, 422, 502, 503]);
function failure(error: unknown): { error: string; status: Status } {
  if (error instanceof BrowserError) return { error: error.message, status: (known.has(error.status) ? error.status : 400) as Status };
  if (error instanceof SandboxError) return { error: error.message, status: (error.code === "exists" ? 409 : error.code === "not_found" ? 404 : error.code === "invalid_id" || error.code === "invalid_request" ? 400 : 503) as Status };
  return { error: "The browser service failed in a way it did not expect. Try again; if it repeats, check the Stack log.", status: 503 };
}

export const browserRoutes = apiRouter<AppEnv>();
// Each handler keeps its own try so the typed status reaches the wire.
browserRoutes.openapi(createR, async (c) => {
  const body = c.req.valid("json");
  try { await createBrowserSession({ id: body.id, driver: body.driver, keyName: (c.req.raw as Request & { __stackAppKeyName?: string }).__stackAppKeyName ?? null, ...(body.egress === undefined ? {} : { egress: body.egress }), ...(body.allow_hosts === undefined ? {} : { allow_hosts: body.allow_hosts }), ...(body.deny_hosts === undefined ? {} : { deny_hosts: body.deny_hosts }), ...(body.confirm === undefined ? {} : { confirm: body.confirm }), ...(body.downloads === undefined ? {} : { downloads: body.downloads }), ...(body.profile === undefined ? {} : { profile: body.profile }), ...(body.max_minutes === undefined ? {} : { max_minutes: body.max_minutes }), ...(body.max_actions === undefined ? {} : { max_actions: body.max_actions }), ...(body.history === undefined ? {} : { history: body.history }) }); return c.json(browserSessions.view(body.id), 201); }
  catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); }
});
browserRoutes.openapi(listR, (c) => c.json({ sessions: browserSessions.list() }, 200));
// Fixed paths first: `/profiles` must not be taken for a session id.
browserRoutes.openapi(profilesR, (c) => { const inUse = new Set(openProfiles()); return c.json({ profiles: listProfiles().map((p) => ({ ...p, in_use: inUse.has(p.name) })) }, 200); });
browserRoutes.openapi(profileDeleteR, (c) => {
  const name = c.req.valid("param").id;
  if (openProfiles().includes(name)) return c.json({ error: "Another session has this profile open. Close it first." }, 409);
  clearHistory(`profile:${name}`);
  return deleteProfile(name) ? c.json({ ok: true as const }, 200) : c.json({ error: "No saved profile has this name. List the profiles and use one of those names." }, 404);
});
browserRoutes.openapi(sitesR, (c) => { const { q, profile } = c.req.valid("query"); const name = profile?.trim(); return c.json({ suggestions: suggestAddresses(name ? `profile:${name}` : null, q) }, 200); });
browserRoutes.openapi(suggestR, (c) => { try { const id = c.req.valid("param").id; return c.json({ suggestions: suggestAddresses(historyOwner(id), c.req.valid("query").q) }, 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(getR, (c) => { try { return c.json(browserSessions.view(c.req.valid("param").id), 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(gotoR, async (c) => { try { return c.json(await browserSessions.goto(c.req.valid("param").id, c.req.valid("json").address), 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(snapshotR, async (c) => { try { const { subtree } = c.req.valid("query"); return c.json(await browserSessions.snapshot(c.req.valid("param").id, subtree === undefined ? {} : { subtree }), 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(extractR, async (c) => { try { return c.json(await browserSessions.extract(c.req.valid("param").id), 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(screenshotR, async (c) => { try { const png = await browserSessions.screenshot(c.req.valid("param").id); return c.body(png as unknown as ArrayBuffer, 200, { "content-type": "image/png", "cache-control": "no-store" }); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(actR, async (c) => {
  try { const done = await browserSessions.act(c.req.valid("param").id, c.req.valid("json")); return "needs_approval" in done ? c.json({ needs_approval: true as const }, 202) : c.json({ done: true as const }, 200); }
  catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); }
});
browserRoutes.openapi(handoffR, (c) => { try { return c.json(browserSessions.handoff(c.req.valid("param").id, c.req.valid("json").reason), 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(resumeR, async (c) => { try { const id = c.req.valid("param").id; const view = browserSessions.resume(id); await saveBrowserProfile(id); return c.json(view, 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(approveR, async (c) => { try { await browserSessions.approve(c.req.valid("param").id); return c.json({ ok: true as const }, 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(refuseR, (c) => { try { browserSessions.refuse(c.req.valid("param").id); return c.json({ ok: true as const }, 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(deleteR, async (c) => { try { await closeBrowserSession(c.req.valid("param").id); return c.json({ ok: true as const }, 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(downloadsR, (c) => { try { return c.json(browserSessions.downloads(c.req.valid("param").id), 200); } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); } });
browserRoutes.openapi(downloadFileR, (c) => {
  try {
    const { id, download } = c.req.valid("param");
    const file = browserSessions.downloadFile(id, download);
    // Served as an opaque attachment: no sniffing, no inline display, and a sandboxing policy in case a browser opens it anyway.
    return c.body(file.stream as unknown as ReadableStream, 200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${file.name.replaceAll('"', "")}"; filename*=UTF-8''${encodeURIComponent(file.name)}`, "x-content-type-options": "nosniff", "content-security-policy": "sandbox", "cache-control": "no-store" });
  } catch (error) { const f = failure(error); return c.json({ error: f.error }, f.status); }
});
