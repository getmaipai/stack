// W3-E (T1): GET /stack/v1/sandboxes/{id}/terminal, the terminal websocket into a sandbox machine. Keystrokes and screen output are
// binary frames; a text frame {"resize":{"cols":n,"rows":n}} resizes the tmux window; anything else closes 1003. One attach per sandbox
// at a time: a second connection closes the first. Closing kills only the attach process, so tmux keeps the shell and its scrollback
// for the next attach. Auth and the upgrade follow the browser viewer's pattern (routes/browserStream.ts).
import { Hono } from "hono";
import { upgradeWebSocket } from "@/routes/speech";
import { inputAuthorized, originAllowed } from "@/routes/browserStream";
import { dataDir } from "@/lib/paths";
import { sandboxService, SandboxError, type TerminalSession } from "@/lib/sandbox";

/** The credential check both the terminal websocket and the agent-window resource use. */
const needCredential = async (headers: Headers): Promise<Response | null> => {
  if (!(await inputAuthorized({ get: (name: string) => headers.get(name) }))) return new Response(JSON.stringify({ error: "The terminal needs a credential. Send Home's token or sign in to the admin page, then open it again." }), { status: 401, headers: { "content-type": "application/json" } });
  return null;
};

/** The most one input frame carries, in bytes: keystrokes or one resize message. Larger closes 1009. */
const MAX_INPUT_BYTES = 64 * 1024;
/** The attach each sandbox currently has, so a second connection can close the first. */
const attaches = new Map<string, { close(): void }>();

export const sandboxTerminalRoutes = new Hono();
sandboxTerminalRoutes.get("/:id/terminal", async (c, next) => {
  if (!originAllowed(c.req.header("origin"), c.req.header("host"))) return c.json({ error: "This page may not open the terminal. Open it from the Stack or Home." }, 403);
  const id = c.req.param("id");
  try { sandboxService(dataDir).get(id); } catch (error) {
    if (error instanceof SandboxError) return c.json({ error: error.message }, error.status as 404);
    throw error;
  }
  // A terminal drives a real shell, so it needs a credential like any write: Home's token or a signed-in admin session cookie.
  const refused = await needCredential(c.req.raw.headers);
  if (refused) return refused;
  await next();
}, upgradeWebSocket((c) => {
  const id = c.req.param("id") ?? "";
  let term: TerminalSession | null = null;
  let mine: { close(): void } | null = null;
  // The page sends its size the moment the socket opens, while the attach is still starting: hold those frames and apply them after it.
  let early: (string | Uint8Array)[] | null = [];
  const apply = async (frame: string | Uint8Array, client: { close(code?: number, reason?: string): void }): Promise<void> => {
    if (!term) return;
    if (typeof frame !== "string") { term.write(frame); return; } // binary frames are keystrokes
    let parsed: unknown;
    try { parsed = JSON.parse(frame); } catch { parsed = undefined; }
    const resize = parsed !== null && typeof parsed === "object" ? (parsed as { resize?: unknown }).resize : undefined;
    if (resize !== null && typeof resize === "object" && typeof (resize as { cols?: unknown }).cols === "number" && typeof (resize as { rows?: unknown }).rows === "number") {
      try { await term.resize((resize as { cols: number }).cols, (resize as { rows: number }).rows); } catch { /* a refused size simply does not resize */ }
      return;
    }
    try { client.close(1003, "Send binary frames for keystrokes or a resize text frame."); } catch { /* already closed */ }
  };
  return {
    async onOpen(_event, client) {
      const previous = attaches.get(id);
      if (previous) previous.close(); // one attach per sandbox: the newest wins
      // window=agent attaches the coding agent's own tmux session; anything else keeps the plain shell, unchanged.
      const window = c.req.query("window") === "agent" ? "agent" : "shell";
      try { term = await sandboxService(dataDir).terminal(id, { cols: 80, rows: 24 }, window); }
      catch (error) {
        const message = error instanceof Error ? error.message : "The terminal could not attach.";
        try { client.send(JSON.stringify({ t: "error", error: message })); } catch { /* the caller left */ }
        try { client.close(1011, "The terminal could not attach."); } catch { /* already closed */ }
        return;
      }
      attaches.get(id)?.close(); // another caller attached while this one was starting
      mine = { close: () => { try { term?.close(); } catch { /* already gone */ } } };
      attaches.set(id, mine);
      term.onData((data) => { try { client.send(data as Uint8Array<ArrayBuffer>); } catch { /* the caller left */ } });
      term.onExit(() => { try { client.close(1000, "The terminal session ended."); } catch { /* already closed */ } });
      const held = early ?? [];
      for (const frame of held) await apply(frame, client); // frames that arrive during this loop join the same list, in order
      early = null;
    },
    async onMessage(event, client) {
      const raw = event.data;
      let frame: string | Uint8Array;
      if (typeof raw === "string") frame = raw;
      else if (raw instanceof Uint8Array) frame = raw;
      else if (raw instanceof Blob) frame = new Uint8Array(await raw.arrayBuffer());
      else frame = new Uint8Array(raw as ArrayBufferLike);
      const size = typeof frame === "string" ? new TextEncoder().encode(frame).length : frame.length;
      if (size > MAX_INPUT_BYTES) { try { client.close(1009, "That frame is over 64 KiB."); } catch { /* already closed */ } return; }
      if (early) { if (early.length < 64) early.push(frame); return; }
      await apply(frame, client);
    },
    async onClose() {
      if (attaches.get(id) === mine) attaches.delete(id); // never drop a newer caller's entry
      try { term?.close(); } catch { /* already gone */ }
      term = null;
    },
  };
}));

// POST /:id/agent-window supplies Pi's models.json before the agent window attaches; DELETE removes it now.
sandboxTerminalRoutes.post("/:id/agent-window", async (c) => {
  if (!originAllowed(c.req.header("origin"), c.req.header("host"))) return c.json({ error: "This page may not open the terminal. Open it from the Stack or Home." }, 403);
  const refused = await needCredential(c.req.raw.headers);
  if (refused) return refused;
  const body = await c.req.json().catch(() => undefined);
  const { config, mode } = (body !== null && typeof body === "object" ? body : {}) as { config?: unknown; mode?: unknown };
  if (typeof config !== "string") return c.json({ error: "The body must be {config: text}: Pi's models.json content. Send it as a JSON object with a config field." }, 400);
  try { return c.json(await sandboxService(dataDir).setAgentWindow(c.req.param("id"), config, mode), 201); }
  catch (error) {
    if (error instanceof SandboxError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});
sandboxTerminalRoutes.delete("/:id/agent-window", async (c) => {
  if (!originAllowed(c.req.header("origin"), c.req.header("host"))) return c.json({ error: "This page may not open the terminal. Open it from the Stack or Home." }, 403);
  const refused = await needCredential(c.req.raw.headers);
  if (refused) return refused;
  try { return c.json(await sandboxService(dataDir).deleteAgentWindow(c.req.param("id")), 200); }
  catch (error) {
    if (error instanceof SandboxError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});
