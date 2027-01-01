// CODE-SANDBOX-02: the egress proxy behind a sandbox's allowed websites. One proxy per sandbox, bound to the sandbox network's gateway address; the
// machine's network lock (lib/sandbox.ts, sandbox-entry.sh) lets it reach nothing but that address and port, so this is its only way out.
// Rules, from the owner's ruling: the hosts come only from the adult-set list Home sends; an exact name matches (www and the bare name count as one,
// nothing else: no suffix, no wildcard, no address); the name is resolved HERE, every answer is checked, and the connection goes to a checked
// address, so a listed name cannot lead into the home network. Only http and https (CONNECT tunnels, never opened up), ports 80 and 443. A redirect
// is the client's next request and is checked like any other. Logs and counts hold host names and numbers only: never a path, header or body.
import net from "node:net";
import { classifyHost } from "@/egress/serviceWall/hosts";
import { lookup } from "node:dns/promises";
import { addressIsRefused } from "@/egress/guard";
import { logger } from "@/lib/log";

export const ALLOWED_PORTS: readonly number[] = [80, 443];
const MAX_HEAD_BYTES = 64 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_MS = 5 * 60_000;
const MAX_COUNTED_HOSTS = 200;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_NAME = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);
const HOME_SUFFIXES = [".local", ".lan", ".home", ".home.arpa", ".internal", ".localhost", ".intranet", ".corp", ".private"];

export const refusalSentence = (host: string): string => `The sandbox may not reach ${host}. An adult can allow it in Settings, Coding, Sites the coding helper may reach.`;

/** Lowercase, one trailing dot removed, one leading "www." removed: the one equivalence the list allows. */
const canon = (host: string): string => host.trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");

/** The list as the proxy will hold it: exact names only. Anything else is refused whole, never trimmed to something that looks safe. */
export function normalizeAllowlist(entries: string[]): { ok: true; hosts: string[] } | { ok: false; error: string } {
  const hosts: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim().toLowerCase();
    const shown = entry.length > 40 ? `${entry.slice(0, 40)}...` : entry;
    const lastLabel = entry.split(".").at(-1) ?? "";
    if (!HOST_NAME.test(entry) || entry.length > 253 || /^\d+$/.test(lastLabel) || HOME_SUFFIXES.some((suffix) => entry.endsWith(suffix))) {
      return { ok: false, error: `"${shown}" is not an exact public host name. Name each site like pypi.org, with no wildcard, network address, port, scheme or path.` };
    }
    if (!hosts.includes(entry)) hosts.push(entry);
  }
  return { ok: true, hosts };
}

/** Exact match after the www equivalence. api.example.com is not example.com. */
export function hostAllowed(host: string, hosts: string[]): boolean {
  const wanted = canon(host);
  return wanted !== "" && hosts.some((entry) => canon(entry) === wanted);
}

export interface ProxyCounts { allowed: number; refused: number; hosts: Record<string, { allowed: number; refused: number }> }
export interface SandboxProxy { port: number; stop(): Promise<void>; counts(): ProxyCounts }
export interface SandboxProxyOptions {
  hostname: string;
  port?: number;
  hosts: string[];
  /** Every address the name has. Tests pass a fake. */
  resolve?: (host: string) => Promise<string[]>;
  /** Connects to one already checked address. Tests pass a fake. */
  connect?: (ip: string, port: number) => Promise<net.Socket> | net.Socket;
  log?: (line: string) => void;
}

const defaultResolve = async (host: string): Promise<string[]> => (await lookup(host, { all: true, verbatim: true })).map((row) => row.address);
const defaultConnect = (ip: string, port: number): net.Socket => net.connect({ host: ip, port });
const REASONS: Record<number, string> = { 200: "Connection Established", 400: "Bad Request", 403: "Forbidden", 431: "Request Header Fields Too Large", 502: "Bad Gateway" };

function reply(client: net.Socket, status: number, text: string): void {
  const body = `${text}\n`;
  client.end(`HTTP/1.1 ${status} ${REASONS[status] ?? "Error"}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
}

type Verdict = { ok: true; addresses: string[]; logHost: string } | { ok: false; status: number; text: string; reason: string; logHost: string };

/** Waits until the socket is connected, or says why not. */
function connected(socket: net.Socket): Promise<boolean> {
  return new Promise((resolve) => {
    if (!socket.connecting && !socket.destroyed) return resolve(true);
    const done = (ok: boolean) => { clearTimeout(timer); socket.removeListener("connect", onConnect); socket.removeListener("error", onError); if (!ok) socket.destroy(); resolve(ok); };
    const onConnect = () => done(true); const onError = () => done(false);
    const timer = setTimeout(() => done(false), CONNECT_TIMEOUT_MS);
    socket.once("connect", onConnect); socket.once("error", onError);
  });
}

export async function startSandboxProxy(options: SandboxProxyOptions): Promise<SandboxProxy> {
  const checked = normalizeAllowlist(options.hosts);
  if (!checked.ok) throw new Error(checked.error);
  const hosts = checked.hosts;
  const resolve = options.resolve ?? defaultResolve;
  const connect = options.connect ?? defaultConnect;
  const log = options.log ?? ((line: string) => logger.appendLine(line));
  const counts: ProxyCounts = { allowed: 0, refused: 0, hosts: {} };
  const live = new Set<net.Socket>();

  const note = (host: string, allowed: boolean, reason = ""): void => {
    const name = counts.hosts[host] ? host : Object.keys(counts.hosts).length < MAX_COUNTED_HOSTS ? host : "other";
    const row = counts.hosts[name] ?? (counts.hosts[name] = { allowed: 0, refused: 0 });
    if (allowed) { counts.allowed += 1; row.allowed += 1; } else { counts.refused += 1; row.refused += 1; }
    log(`sandbox.egress ${allowed ? "allowed" : "refused"} host=${host}${reason ? ` reason=${reason}` : ""}`);
  };

  /** The one decision: listed, a web port, resolving only to public addresses. Returns the address to connect to. */
  async function admit(rawHost: string, port: number): Promise<Verdict> {
    const host = rawHost.trim().toLowerCase().replace(/\.$/, "");
    const isAddress = host.startsWith("[") || /^[\d.]+$/.test(host) || host.includes(":");
    const logHost = !isAddress && /^[a-z0-9.-]{1,253}$/.test(host) ? host : "address";
    if (isAddress) return { ok: false, status: 403, text: `The sandbox may not reach ${logHost === "address" ? "a network address" : host}. Reach a site by its name, and an adult can allow the name in Settings, Coding, Sites the coding helper may reach.`, reason: "address", logHost };
    if (classifyHost(host)) return { ok: false, status: 403, text: `The sandbox may not reach ${host}. Code agents never send requests to video or skip services.`, reason: "not_listed", logHost };
    if (!hostAllowed(host, hosts)) return { ok: false, status: 403, text: refusalSentence(host), reason: "not_listed", logHost };
    if (!ALLOWED_PORTS.includes(port)) return { ok: false, status: 403, text: `The sandbox may only use ports 80 and 443 on ${host}.`, reason: "port", logHost };
    let addresses: string[];
    try { addresses = await resolve(host); } catch { addresses = []; }
    if (addresses.length === 0) return { ok: false, status: 502, text: `The sandbox could not find ${host}. Check the name and try again.`, reason: "dns", logHost };
    if (addresses.some((address) => addressIsRefused(address))) return { ok: false, status: 403, text: `The sandbox may not reach ${host} because its name points inside a home network, which nothing in the sandbox may reach.`, reason: "private_address", logHost };
    return { ok: true, addresses, logHost };
  }

  async function open(addresses: string[], port: number): Promise<net.Socket | null> {
    for (const ip of addresses) {
      let socket: net.Socket;
      try { socket = await connect(ip, port); } catch { continue; }
      socket.on("error", () => undefined);
      if (await connected(socket)) return socket;
    }
    return null;
  }

  async function serve(client: net.Socket, head: string, rest: Buffer): Promise<void> {
    const lines = head.split("\r\n");
    const request = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(lines[0] ?? "");
    if (!request) return reply(client, 400, "The sandbox proxy could not read that request. Send an http or https web address.");
    const [, method, target] = request as unknown as [string, string, string];
    let host: string; let port: number; let path = "/";
    if (method === "CONNECT") {
      const split = target.lastIndexOf(":");
      host = split > 0 ? target.slice(0, split) : target; port = split > 0 ? Number(target.slice(split + 1)) : 443;
      if (!Number.isInteger(port)) return reply(client, 400, "The sandbox proxy needs a host and a port, like example.com:443.");
    } else {
      let url: URL;
      try { url = new URL(target); } catch { return reply(client, 400, "The sandbox proxy needs the full web address of the site. Use an http address, or https through a tunnel."); }
      if (url.protocol !== "http:" || url.username !== "" || url.password !== "") return reply(client, 400, "The sandbox proxy takes plain http addresses with no user name, and https through a tunnel.");
      host = url.hostname; port = url.port === "" ? 80 : Number(url.port); path = `${url.pathname}${url.search}`;
    }
    const verdict = await admit(host, port);
    if (!verdict.ok) { note(verdict.logHost, false, verdict.reason); return reply(client, verdict.status, verdict.text); }
    const upstream = await open(verdict.addresses, port);
    if (!upstream) { note(verdict.logHost, false, "unreachable"); return reply(client, 502, `The sandbox could not reach ${host}. Try again in a minute.`); }
    note(verdict.logHost, true);
    live.add(upstream); upstream.once("close", () => live.delete(upstream));
    upstream.setTimeout(IDLE_MS, () => upstream.destroy());
    if (method === "CONNECT") {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (rest.length > 0) upstream.write(rest);
    } else {
      const kept = lines.slice(1).filter((line) => line !== "" && !/^(host|connection|keep-alive|upgrade|te|trailer|proxy-[a-z-]*):/i.test(line));
      upstream.write(`${method} ${path} HTTP/1.1\r\nHost: ${new URL(target).host}\r\n${kept.map((line) => `${line}\r\n`).join("")}Connection: close\r\n\r\n`);
      if (rest.length > 0) upstream.write(rest);
    }
    upstream.on("close", () => client.destroy()); client.on("close", () => upstream.destroy());
    client.pipe(upstream); upstream.pipe(client);
    client.resume();
  }

  const server = net.createServer((client) => {
    live.add(client); client.once("close", () => live.delete(client));
    client.on("error", () => undefined);
    client.setTimeout(IDLE_MS, () => client.destroy());
    let buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) { if (buffer.length > MAX_HEAD_BYTES) { client.removeListener("data", onData); reply(client, 431, "The request is too large for the sandbox proxy."); } return; }
      if (end > MAX_HEAD_BYTES) { client.removeListener("data", onData); return reply(client, 431, "The request is too large for the sandbox proxy."); }
      client.removeListener("data", onData); client.pause();
      void serve(client, buffer.subarray(0, end).toString("latin1"), buffer.subarray(end + 4)).catch(() => { if (!client.destroyed) client.destroy(); });
    };
    client.on("data", onData);
  });
  await new Promise<void>((resolveListen, rejectListen) => { server.once("error", rejectListen); server.listen(options.port ?? 0, options.hostname, () => resolveListen()); });
  return {
    port: (server.address() as net.AddressInfo).port,
    counts: () => JSON.parse(JSON.stringify(counts)) as ProxyCounts,
    stop: () => new Promise<void>((done) => { for (const socket of live) socket.destroy(); server.close(() => done()); }),
  };
}
