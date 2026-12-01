// BROWSER-25: one Chromium debugging pipe, several clients. The pipe carries one CDP connection, so a second client (Playwright, for the
// agent's actions) shares it through this relay: every client's request ids are renumbered on the way in and put back on the way out,
// and events go to every client. Playwright reaches it over a loopback WebSocket with an unguessable path that accepts one connection.
// Nothing here reads page content; it only moves messages.
import type { Server } from "bun";

export interface MuxClient { send(message: string): void; detach(): void }

export class CdpMux {
  private nextId = 1;
  private readonly pending = new Map<number, { deliver: (message: string) => void; id: number }>();
  private readonly clients = new Set<(message: string) => void>();
  /** Explicit attaches in flight, by target: Chromium announces the new session to the whole pipe, but only its asker may see it. */
  private readonly attaching = new Map<string, (message: string) => void>();
  /** Sessions one client attached for itself; their events go to that client alone. */
  private readonly owners = new Map<string, (message: string) => void>();
  constructor(private readonly toBrowser: (message: string) => void) {}

  /** A new client; `onMessage` gets its own replies (with its own ids) and every event. */
  attach(onMessage: (message: string) => void): MuxClient {
    this.clients.add(onMessage);
    const mine = new Set<number>();
    return {
      send: (message) => {
        let parsed: { id?: unknown };
        try { parsed = JSON.parse(message) as { id?: unknown }; } catch { return; }
        if (typeof parsed.id !== "number") { this.toBrowser(message); return; }
        const sent = parsed as { method?: unknown; params?: { targetId?: unknown } };
        if (sent.method === "Target.attachToTarget" && typeof sent.params?.targetId === "string") this.attaching.set(sent.params.targetId, onMessage);
        const id = this.nextId++;
        this.pending.set(id, { deliver: onMessage, id: parsed.id });
        mine.add(id);
        this.toBrowser(JSON.stringify({ ...parsed, id }));
      },
      detach: () => { this.clients.delete(onMessage); for (const id of mine) this.pending.delete(id); for (const [session, owner] of this.owners) if (owner === onMessage) this.owners.delete(session); for (const [target, asker] of this.attaching) if (asker === onMessage) this.attaching.delete(target); },
    };
  }

  /** One message from the browser: a reply goes to the client that asked, an event to all. */
  fromBrowser(message: string): void {
    let parsed: { id?: unknown };
    try { parsed = JSON.parse(message) as { id?: unknown }; } catch { return; }
    if (typeof parsed.id === "number") {
      const entry = this.pending.get(parsed.id);
      if (entry === undefined) return;
      this.pending.delete(parsed.id);
      entry.deliver(JSON.stringify({ ...parsed, id: entry.id }));
      return;
    }
    const event = parsed as { method?: string; sessionId?: string; params?: { sessionId?: string; targetInfo?: { targetId?: string } } };
    if (event.method === "Target.attachedToTarget" && typeof event.params?.sessionId === "string") {
      const asker = this.attaching.get(event.params.targetInfo?.targetId ?? "");
      if (asker !== undefined && this.clients.has(asker)) { this.attaching.delete(event.params.targetInfo!.targetId!); this.owners.set(event.params.sessionId, asker); asker(message); return; }
    }
    const owner = this.owners.get(event.method === "Target.detachedFromTarget" ? event.params?.sessionId ?? "" : event.sessionId ?? "");
    if (owner !== undefined) {
      if (event.method === "Target.detachedFromTarget") this.owners.delete(event.params?.sessionId ?? "");
      if (this.clients.has(owner)) owner(message);
      return;
    }
    for (const deliver of this.clients) deliver(message);
  }
}

export interface MuxEndpoint { url: string; close(): void }

/** A loopback WebSocket onto the mux: random path, one connection at a time, a second is refused. */
export function serveMux(mux: CdpMux): MuxEndpoint {
  const path = `/${crypto.randomUUID().replaceAll("-", "")}`;
  let client: MuxClient | null = null;
  let active: unknown = null;
  const server: Server<unknown> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, srv) {
      if (new URL(request.url).pathname !== path || active !== null) return new Response("Not found", { status: 404 });
      return srv.upgrade(request, { data: undefined }) ? undefined : new Response("Upgrade needed", { status: 426 });
    },
    websocket: {
      maxPayloadLength: 256 * 1024 * 1024,
      open(ws) { active = ws; client = mux.attach((message) => { ws.send(message); }); },
      message(_ws, message) { client?.send(typeof message === "string" ? message : new TextDecoder().decode(message)); },
      close() { client?.detach(); client = null; active = null; },
    },
  });
  return { url: `ws://127.0.0.1:${server.port}${path}`, close: () => { client?.detach(); void server.stop(true); } };
}
