// BROWSER-06: a local MCP command over the Stack's browser routes. A separate program the person runs; MCP over stdio, one JSON message per line.
const REFUSAL = "Set MAIPAI_STACK_APP_KEY to an app key with the browser scope (admin page, Connections, App keys), then start this command again.";

const key = (process.env.MAIPAI_STACK_APP_KEY ?? "").trim();
if (!key.startsWith("mpk_")) {
  process.stderr.write(REFUSAL + "\n");
  process.exit(1);
}

const stack = (process.env.MAIPAI_STACK_URL ?? "http://127.0.0.1:8770").replace(/\/+$/, "");
const sessionsPath = "/stack/v1/browser/sessions";
// A new session's first page can fail once while its network settles (seen live as net::ERR_NETWORK_CHANGED), so the first open retries.
const RETRY_MS = Number(process.env.MAIPAI_MCP_RETRY_MS ?? 1500);

type ToolResult = { content: Array<Record<string, string>>; isError?: boolean };
const asText = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const asError = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

async function ask(path: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(stack + path, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function errorText(res: Response): Promise<string> {
  const raw = await res.text();
  let message = raw.length > 0 ? raw : `The Stack answered ${res.status}.`;
  try {
    const parsed = JSON.parse(raw) as { error?: string };
    if (typeof parsed.error === "string" && parsed.error.length > 0) message = parsed.error;
  } catch {}
  if (res.status === 401 || res.status === 403) message = `${REFUSAL} ${message}`;
  return message;
}

async function callTool(name: string, args: Record<string, any>): Promise<ToolResult> {
  try {
    if (name === "browser_open") {
      const id = `mcp-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const created = await ask(sessionsPath, "POST", { id, driver: "agent", ...(typeof args.profile === "string" ? { profile: args.profile } : {}), ...(Array.isArray(args.allow_hosts) ? { allow_hosts: args.allow_hosts } : {}) });
      if (!created.ok) return asError(await errorText(created));
      const session = (await created.json()) as { id: string };
      if (typeof args.url !== "string") return asText(JSON.stringify(session));
      let gone = await ask(`${sessionsPath}/${session.id}/goto`, "POST", { address: args.url });
      for (let tries = 0; !gone.ok && gone.status === 502 && tries < 2; tries += 1) {
        await Bun.sleep(RETRY_MS);
        gone = await ask(`${sessionsPath}/${session.id}/goto`, "POST", { address: args.url });
      }
      if (!gone.ok) {
        const message = await errorText(gone);
        return asError(gone.status === 409 && message.includes("Do not retry") ? message : `${message} The session ${session.id} is open; retry browser_goto on it or close it with browser_close.`);
      }
      return asText(JSON.stringify(await gone.json()));
    }
    const routes: Record<string, () => Promise<Response>> = {
      browser_list: () => ask(sessionsPath),
      browser_goto: () => ask(`${sessionsPath}/${args.id}/goto`, "POST", { address: args.url }),
      browser_snapshot: () => ask(`${sessionsPath}/${args.id}/snapshot`),
      browser_extract: () => ask(`${sessionsPath}/${args.id}/extract`),
      browser_screenshot: () => ask(`${sessionsPath}/${args.id}/screenshot`),
      browser_act: () => ask(`${sessionsPath}/${args.id}/act`, "POST", args.action ?? {}),
      browser_close: () => ask(`${sessionsPath}/${args.id}`, "DELETE"),
    };
    const route = routes[name];
    if (route === undefined) return asError(`Unknown tool ${name}.`);
    const res = await route();
    if (!res.ok) return asError(await errorText(res));
    if (name === "browser_screenshot") {
      const data = Buffer.from(await res.arrayBuffer()).toString("base64");
      return { content: [{ type: "image", mimeType: "image/png", data }] };
    }
    return asText(JSON.stringify(await res.json()));
  } catch (error) {
    return asError(`The Stack could not be reached at ${stack}: ${String(error instanceof Error ? error.message : error)}`);
  }
}

const actionSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["click", "type", "press", "select", "scroll", "wait"] },
    ref: { type: "string", maxLength: 40 },
    text: { type: "string", maxLength: 4000 },
    key: { type: "string", maxLength: 40 },
    value: { type: "string", maxLength: 1000 },
    submit: { type: "boolean" },
    amount: { type: "number" },
  },
  required: ["action"],
};
const idSchema = { type: "string", description: "The session id." };
const tools = [
  { name: "browser_list", description: "List every open browser session on the Stack.", inputSchema: { type: "object", properties: {} } },
  { name: "browser_open", description: "Start a browser session, opening the given address when one is given.", inputSchema: { type: "object", properties: { url: { type: "string" }, profile: { type: "string", maxLength: 40 }, allow_hosts: { type: "array", items: { type: "string" }, description: "When not empty, the only sites the session may open. A session with a profile needs it." } } } },
  { name: "browser_goto", description: "Open an http or https address in an open session.", inputSchema: { type: "object", properties: { id: idSchema, url: { type: "string" } }, required: ["id", "url"] } },
  { name: "browser_snapshot", description: "Read the page as a compact text tree with refs.", inputSchema: { type: "object", properties: { id: idSchema }, required: ["id"] } },
  { name: "browser_extract", description: "Read the readable text of the page.", inputSchema: { type: "object", properties: { id: idSchema }, required: ["id"] } },
  { name: "browser_screenshot", description: "Take a PNG picture of the page.", inputSchema: { type: "object", properties: { id: idSchema }, required: ["id"] } },
  { name: "browser_act", description: "Do one action on the page, passed through as the act route's body.", inputSchema: { type: "object", properties: { id: idSchema, action: actionSchema }, required: ["id", "action"] } },
  { name: "browser_close", description: "Close a browser session.", inputSchema: { type: "object", properties: { id: idSchema }, required: ["id"] } },
];

function send(message: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(message) + "\n");
}

async function handle(line: string): Promise<void> {
  let message: { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, any> } };
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "The line is not JSON." } });
    return;
  }
  const { id, method, params } = message;
  const hasId = id !== undefined;
  if (method === "initialize") {
    send({ jsonrpc: "2.0", id: id ?? null, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "maipai-stack-browser", version: "0.1.0" } } });
  } else if (method === "notifications/initialized") {
    // No reply to a notification.
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id: id ?? null, result: {} });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id: id ?? null, result: { tools } });
  } else if (method === "tools/call") {
    const name = params?.name ?? "";
    if (!tools.some((tool) => tool.name === name)) {
      if (hasId) send({ jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: `No tool named ${name || "(none)"}. Ask for tools/list.` } });
      return;
    }
    const result = await callTool(name, params?.arguments ?? {});
    if (hasId) send({ jsonrpc: "2.0", id: id ?? null, result });
  } else if (hasId) {
    send({ jsonrpc: "2.0", id: id ?? null, error: { code: -32601, message: `This command does not answer ${method}.` } });
  }
}

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffer = "";
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  buffer += decoder.decode(value, { stream: true });
  for (;;) {
    const at = buffer.indexOf("\n");
    if (at < 0) break;
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (line.length > 0) await handle(line);
  }
}

export {};
