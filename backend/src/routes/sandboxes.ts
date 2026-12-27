// CODE-SANDBOX-01b: /stack/v1/sandboxes. Home asks; the Stack owns the machines (lib/sandbox.ts). Who may call is the global guard.
import { createRoute, z } from "@hono/zod-openapi";
import { apiRouter, errorResponses, idParamSchema } from "@maipai/core/src/openapi";
import type { AppEnv } from "@/types";
import { dataDir } from "@/lib/paths";
import { sandboxService, SandboxError } from "@/lib/sandbox";

const SandboxNetwork = z.object({ policy: z.enum(["none", "hosts"]), hosts: z.array(z.string()), state: z.enum(["none", "enforced"]).describe("`enforced` only while the machine's network lock is loaded (direct egress blocked) and its proxy listens.") }).openapi("SandboxNetwork");
const Sandbox = z.object({ id: z.string(), machine: z.string(), state: z.enum(["running", "stopped"]), workspace: z.string(), cpus: z.number(), memory_gb: z.number(), created_at: z.string(), last_active_at: z.string(), network: SandboxNetwork }).openapi("Sandbox");
const CreateBody = z.object({
  id: z.string().describe("The session's id; names the machine."),
  workspace: z.string().describe("Absolute path of an existing folder inside the coding folder; the only folder the machine sees."),
  cpus: z.number().int().optional().describe("Defaults to 4, clamped to 1 to 8."),
  memory_gb: z.number().int().optional().describe("Defaults to 4, clamped to 1 to 16."),
  env: z.record(z.string(), z.string().max(2000)).optional().describe("Plain variables the agent can read; never a secret."),
  gateway_ports: z.array(z.number().int().min(1).max(65535)).max(4).optional().describe("TCP ports on the host-only gateway address the machine may reach (Home's own port, for its coding gateway). Added to STACK_SANDBOX_ALLOWED_PORTS."),
  network: z.object({ policy: z.enum(["none", "hosts"]), hosts: z.array(z.string()).default([]) }).optional().describe("policy none: no network. policy hosts: only the named sites, through the egress proxy (CODE-SANDBOX-02); needs at least one host."),
  network_allowlist: z.array(z.string()).max(20).optional().describe("The adult-set list of sites the machine may reach (Home's coding.network_allowlist): exact host names, no wildcard, address or port. Same effect as network {policy: hosts, hosts}; empty or missing means no network."),
});
const createErrors = errorResponses({ 400: "A field is not allowed.", 409: "The id is taken.", 500: "The machine did not start, or its network lock did not load.", 503: "The container system is not running, or the sandbox image is still being built." });
const notFound = errorResponses({ 400: "Bad sandbox id.", 404: "No sandbox with this id.", 409: "The sandbox is in the wrong state for this.", 500: "The sandbox service failed.", 503: "The container system is not ready." });
const ExecBody = z.object({ argv: z.array(z.string()).min(1), cwd: z.string().optional(), env: z.record(z.string(), z.string()).optional() });
const SnapshotBody = z.object({ label: z.string().default("") });
const snapshotR = createRoute({ method: "post", path: "/{id}/snapshots", tags: ["Sandboxes"], summary: "Snapshot the workspace (copy-on-write)", request: { params: idParamSchema("id"), body: { content: { "application/json": { schema: SnapshotBody } } } }, responses: { 201: { content: { "application/json": { schema: z.object({ id: z.string(), files: z.number() }) } }, description: "The snapshot id and its file count." }, ...errorResponses({ 400: "Bad label.", 404: "No sandbox with this id.", 409: "The sandbox is stopped.", 500: "The copy or the lock check failed.", 503: "The container system is not ready." }) } });
const restoreR = createRoute({ method: "post", path: "/{id}/snapshots/{snapshot}/restore", tags: ["Sandboxes"], summary: "Restore the workspace from a snapshot", request: { params: z.object({ id: z.string(), snapshot: z.string() }) }, responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.literal(true) }) } }, description: "The workspace contents are the snapshot's." }, ...errorResponses({ 400: "Bad snapshot id.", 404: "No sandbox or snapshot with this id.", 409: "The sandbox is stopped.", 500: "The copy or the lock check failed.", 503: "The container system is not ready." }) } });
const idParams = { params: idParamSchema("id") };
const changesR = createRoute({ method: "get", path: "/{id}/snapshots/{snapshot}/changes", tags: ["Sandboxes"], summary: "The files a restore would change; nothing is touched", request: { params: z.object({ id: z.string(), snapshot: z.string() }) }, responses: { 200: { content: { "application/json": { schema: z.object({ files: z.array(z.string()), count: z.number() }) } }, description: "At most 200 file paths, and how many there are." }, ...errorResponses({ 400: "Bad snapshot id.", 404: "No sandbox or snapshot with this id.", 500: "The comparison failed." }) } });
const eraseR = createRoute({ method: "delete", path: "/{id}/snapshots", tags: ["Sandboxes"], summary: "Erase every snapshot of one session", request: idParams, responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.literal(true) }) } }, description: "No snapshot of this session is left." }, ...errorResponses({ 400: "Bad sandbox id.", 500: "The sandbox service failed." }) } });
const createR = createRoute({ method: "post", path: "/", tags: ["Sandboxes"], summary: "Start a sandbox machine", request: { body: { content: { "application/json": { schema: CreateBody } } } }, responses: { 201: { content: { "application/json": { schema: Sandbox } }, description: "The machine runs behind its network lock." }, ...createErrors } });
const listR = createRoute({ method: "get", path: "/", tags: ["Sandboxes"], summary: "List sandboxes", responses: { 200: { content: { "application/json": { schema: z.object({ sandboxes: z.array(Sandbox) }) } }, description: "Every sandbox the Stack knows." } } });
const RuntimeSchema = z.object({ container_system: z.enum(["running", "stopped"]), image: z.string(), image_built: z.boolean(), network: z.boolean(), detail: z.string(), network_policies: z.array(z.enum(["none", "hosts"])).describe("The network policies this Stack serves; `hosts` means the allowlist egress proxy is built in.") }).openapi("SandboxRuntime");
const runtimeR = createRoute({ method: "get", path: "/runtime", tags: ["Sandboxes"], summary: "Whether the container system, the sandbox image and the sandbox network are ready", responses: { 200: { content: { "application/json": { schema: RuntimeSchema } }, description: "Read-only facts for the Code ready check; nothing is started." } } });
const getR = createRoute({ method: "get", path: "/{id}", tags: ["Sandboxes"], summary: "One sandbox", request: idParams, responses: { 200: { content: { "application/json": { schema: Sandbox } }, description: "Its state." }, ...notFound } });
const stopR = createRoute({ method: "post", path: "/{id}/stop", tags: ["Sandboxes"], summary: "Stop a sandbox", request: idParams, responses: { 200: { content: { "application/json": { schema: Sandbox } }, description: "Stopped; the workspace folder is untouched." }, ...notFound } });
const deleteR = createRoute({ method: "delete", path: "/{id}", tags: ["Sandboxes"], summary: "Remove a sandbox machine", request: idParams, responses: { 200: { content: { "application/json": { schema: z.object({ ok: z.literal(true) }) } }, description: "The machine is gone; the workspace folder is untouched." }, ...notFound } });

export const sandboxRoutes = apiRouter<AppEnv>();
const fail = (error: unknown): { error: string; status: 400 | 404 | 409 | 500 | 503 } => {
  if (error instanceof SandboxError) return { error: error.message, status: error.status };
  return { error: "The sandbox service failed in a way it did not expect. Try again; if it repeats, check the Stack log.", status: 500 };
};
/** The service's own status on the wire, so a caller can tell "gone" (404) from "not ready, try later" (503). */
const wire = (c: { json: (body: { error: string }, status: 400 | 404 | 409 | 500 | 503) => any }, error: unknown) => {
  const f = fail(error);
  if (f.status === 400) return c.json({ error: f.error }, 400);
  if (f.status === 404) return c.json({ error: f.error }, 404);
  if (f.status === 409) return c.json({ error: f.error }, 409);
  if (f.status === 503) return c.json({ error: f.error }, 503);
  return c.json({ error: f.error }, 500);
};
// Each handler keeps its own try so the typed status reaches the wire.
sandboxRoutes.openapi(createR, async (c) => {
  const body = c.req.valid("json");
  if (body.network?.policy === "hosts" && body.network.hosts.length === 0 && !body.network_allowlist?.length) return c.json({ error: "Network policy hosts needs at least one site. Name the sites, or use policy none for no network." }, 400);
  const networkAllowlist = [...new Set([...(body.network?.policy === "hosts" ? body.network.hosts : []), ...(body.network_allowlist ?? [])])];
  try { return c.json(await sandboxService(dataDir).create({ id: body.id, workspace: body.workspace, cpus: body.cpus, memory_gb: body.memory_gb, env: body.env, gatewayPorts: body.gateway_ports, networkAllowlist }), 201); }
  catch (error) {
    const f = fail(error);
    if (f.status === 400) return c.json({ error: f.error }, 400);
    if (f.status === 409) return c.json({ error: f.error }, 409);
    if (f.status === 503) return c.json({ error: f.error }, 503);
    return c.json({ error: f.error }, 500);
  }
});
sandboxRoutes.openapi(runtimeR, async (c) => c.json(await sandboxService(dataDir).runtimeStatus(), 200));
sandboxRoutes.openapi(listR, (c) => c.json({ sandboxes: sandboxService(dataDir).list() }, 200));
sandboxRoutes.openapi(getR, (c) => {
  try { return c.json(sandboxService(dataDir).get(c.req.valid("param").id), 200); } catch (error) { return wire(c, error); }
});
sandboxRoutes.openapi(stopR, async (c) => {
  try { return c.json(await sandboxService(dataDir).stop(c.req.valid("param").id), 200); } catch (error) { return wire(c, error); }
});
sandboxRoutes.openapi(deleteR, async (c) => {
  try { await sandboxService(dataDir).remove(c.req.valid("param").id); return c.json({ ok: true as const }, 200); } catch (error) { return wire(c, error); }
});

type Status = 400 | 404 | 409 | 500 | 503;
const typed = (error: unknown): { error: string; status: Status } => fail(error);
sandboxRoutes.openapi(snapshotR, async (c) => {
  try { return c.json(await sandboxService(dataDir).snapshot(c.req.valid("param").id, c.req.valid("json").label), 201); }
  catch (error) { return wire(c, error); }
});
sandboxRoutes.openapi(restoreR, async (c) => {
  const { id, snapshot } = c.req.valid("param");
  try { await sandboxService(dataDir).restore(id, snapshot); return c.json({ ok: true as const }, 200); }
  catch (error) { return wire(c, error); }
});

sandboxRoutes.openapi(changesR, (c) => {
  const { id, snapshot } = c.req.valid("param");
  try { return c.json(sandboxService(dataDir).changes(id, snapshot), 200); } catch (error) { return wire(c, error); }
});
sandboxRoutes.openapi(eraseR, (c) => {
  try { sandboxService(dataDir).eraseSnapshots(c.req.valid("param").id); return c.json({ ok: true as const }, 200); } catch (error) { return wire(c, error); }
});

// Exec streams application/x-ndjson, so it is a plain route (the body is checked here). The abort signal of the request kills the process group.
sandboxRoutes.post("/:id/exec", async (c) => {
  const json = (error: string, status: Status) => c.json({ error }, status);
  const parsed = ExecBody.safeParse(await c.req.json().catch(() => undefined));
  if (!parsed.success) return json("The body must be {argv: [text, ...], cwd?, env?}. Send the command as a list of arguments.", 400);
  let stream: AsyncIterable<unknown>;
  try { stream = await sandboxService(dataDir).exec(c.req.param("id"), parsed.data, c.req.raw.signal); }
  catch (error) { const f = typed(error); return json(f.error, f.status); }
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      try { for await (const chunk of stream) controller.enqueue(encoder.encode(`${JSON.stringify(chunk)}\n`)); }
      catch { controller.enqueue(encoder.encode(`${JSON.stringify({ stream: "stderr", text: "The sandbox stream stopped unexpectedly." })}\n${JSON.stringify({ exit: 1 })}\n`)); }
      try { controller.close(); } catch { /* client gone */ }
    },
    cancel() { /* the request signal already killed the process group */ },
  });
  return new Response(body, { status: 200, headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
});
