// The egress relay (EGRESS-04, first half): a small forward proxy inside the Stack for the
// programs the Stack starts (yt-dlp, ffmpeg, uv, the search sidecar). Those programs cannot
// call egressFetch, so they are pointed at the relay and the relay applies the same rules:
// it listens on loopback only, demands a token, refuses home-network destinations, resolves
// the route, fails closed when a route's proxy does not answer, and counts bytes, never names.
// Plan: docs/plans/egress-routes-2026-11-28.md ("The door and the relay", "Security and
// privacy", "Failure modes").
import { lookup } from "node:dns/promises";
import { checkRouteTarget } from "./guard";
import { resolveEgress } from "./resolve";
import {
  internalLogin,
  listRoutes,
  loadForResolve,
  noteProxyFailure,
  noteProxySuccess,
  setRouteState,
} from "./store";
import { DIRECT, EgressError, normalizeHost, type EgressRoute } from "./types";
import { recordEgress } from "./usage";
import { onServiceStop, serviceWall, type Ticket } from "./serviceWall/wall";
import type { ServiceGroup } from "./serviceWall/hosts";

/** The reply header naming the route that carried the call, like the door's. */
const EGRESS_HEADER = "x-maipai-egress";
/** A request head larger than this is refused with 431. */
const MAX_HEAD_BYTES = 64 * 1024;
/** While more than this many chunks wait for a slow peer, the other side pauses. */
const PAUSE_AFTER_QUEUED = 64;

const PRIVATE_MESSAGE = "The Stack does not fetch home-network addresses.";
const TOKEN_MESSAGE = "This program has no valid relay token. Restart it from the Stack.";
const HEAD_TOO_LARGE_MESSAGE = "The request head is too large for the relay.";
const BAD_REQUEST_MESSAGE = "The relay could not read the request line. Send an absolute address.";
const NOT_HTTP_MESSAGE = "The relay speaks http to this computer. Point the program at an http address.";
const LOGIN_REFUSED_MESSAGE = "The route refused the login. Check the route in Network routes.";
const NO_ANSWER_MESSAGE = "The destination did not answer, so nothing was sent. Try again.";
const NO_NAME_MESSAGE = "The name did not resolve, so nothing was sent. Try again.";

/** Refusal texts that name a route, in the door's words. */
const refusedMessage = (name: string): string =>
  `The route ${name} refused the connection. Check the route in Network routes.`;
const downMessage = (name: string): string =>
  `The route ${name} does not answer, so nothing was sent and no direct connection was tried. Check that its proxy is running.`;

type ClientSocket = Bun.Socket<ClientData>;
type PeerSocket = Bun.Socket<PeerData>;
type AnySocket = ClientSocket | PeerSocket;

/** Per-client-connection state held on the listening socket. */
interface ClientData {
  /** The wall's ticket for this connection, and whether the program has gone. */
  ticket?: Ticket;
  closed?: boolean;
  /** Plain http: how much of the one forwarded request's body may still pass. A second request never rides along unchecked. */
  bodyLeft?: number;
  /** Bytes of the request head not parsed yet. */
  chunks: Uint8Array[];
  headDone: boolean;
  /** Set once this connection carries a tunnel or a forwarded request. */
  peer: PeerSocket | null;
  routeName: string | null;
  /** True on a session listener: only an exactly matching strict token is served. */
  strictOnly?: boolean;
}

/** Per-upstream-connection state held on a connected socket. */
interface PeerData {
  /** Where the peer's bytes go. Null holds them until the caller is ready. */
  forward: ((chunk: Uint8Array) => void) | null;
  /** Bytes that arrived before `forward` was set. */
  pending: Uint8Array[];
  /** The client this peer answers, for the close path. */
  client: ClientSocket | null;
  /** True while a CONNECT handshake to a route's proxy is still unread. */
  handshaking: boolean;
  /** One-shot guard: the handshake was already settled one way or the other. */
  settled: boolean;
  routeName: string | null;
}

/** One socket's unwritten bytes, and the socket to pause while they pile up. */
interface Pump {
  queue: Uint8Array[];
  paused: AnySocket | null;
}

interface TokenRecord {
  purpose: string;
  wallPurpose?: string;
  defaultEgress?: string;
  /**
   * True for a browser session: the password must come back exactly as issued. An unknown
   * password never reaches this token, and a strict token is never the fallback for one.
   */
  strict?: boolean;
  /** Site lists for a browser session, enforced where the connection leaves. A name matches itself and its subdomains. */
  allowHosts?: string[];
  denyHosts?: string[];
  background?: boolean;
  personStarted?: boolean;
  /** What this program reached or was refused, for the one who started it. */
  covered?: Set<ServiceGroup>;
  refusal?: string;
}

/** The punycode form of a name, so an IDN entry and the xn-- host a browser sends compare equal; an unusable name stays as written. */
function asciiHost(name: string): string {
  if (name === "") return name;
  try {
    return normalizeHost(name);
  } catch {
    return name;
  }
}

/** True when `host` is `pattern` or a subdomain of it (patterns are bare names, any case, no wildcard characters). */
export function hostMatches(host: string, pattern: string): boolean {
  const h = asciiHost(host.toLowerCase().replace(/\.$/, ""));
  const p = asciiHost(pattern.toLowerCase().replace(/^\.+/, "").replace(/\.$/, ""));
  return p !== "" && (h === p || h.endsWith(`.${p}`));
}

/** The session's own site lists: deny wins; a non-empty allow list admits only what it names. */
function siteRefusal(host: string, token: TokenRecord): string | null {
  if (token.denyHosts?.some((pattern) => hostMatches(host, pattern)) === true) return `This session may not open ${host}. Remove it from the denied sites or start a new session.`;
  const allow = token.allowHosts;
  if (allow !== undefined && allow.length > 0 && !allow.some((pattern) => hostMatches(host, pattern))) return `This session may not open ${host}. Add it to the session's allowed sites or start a new session.`;
  return null;
}

/** The client's Proxy-Authorization parts, plus whether the password was our own token. */
interface ClientAuth {
  username: string;
  password: string;
  /** True when the password came back exactly as issueRelayToken handed it out. */
  echoed: boolean;
}

interface RelayStats {
  requests: number;
  bytesIn: number;
  bytesOut: number;
  failures: number;
  byRoute: Record<string, { requests: number; bytesIn: number; bytesOut: number; failures: number }>;
}

let running: { listener: Bun.TCPSocketListener<ClientData>; port: number; allowPrivate: boolean } | null = null;
let tokens = new Map<string, TokenRecord>();
let stats: RelayStats = emptyStats();
const pumps = new WeakMap<AnySocket, Pump>();

function emptyStats(): RelayStats {
  return {
    requests: 0,
    bytesIn: 0,
    bytesOut: 0,
    failures: 0,
    byRoute: { [DIRECT]: { requests: 0, bytesIn: 0, bytesOut: 0, failures: 0 } },
  };
}

/** Count one request against a route name. Counts only: no host, no path. */
function countRequest(routeName: string, failure: boolean): void {
  stats.requests += 1;
  const row = stats.byRoute[routeName] ?? { requests: 0, bytesIn: 0, bytesOut: 0, failures: 0 };
  stats.byRoute[routeName] = row;
  row.requests += 1;
  if (failure) {
    stats.failures += 1;
    row.failures += 1;
  }
  recordEgress({ route: routeName, purpose: "relay", failed: failure });
}

function recordRelayBytes(route: string | null, direction: "in" | "out", bytes: number): void {
  if (route !== null) recordEgress({ route, purpose: "relay", countRequest: false, ...(direction === "out" ? { bytesIn: bytes } : { bytesOut: bytes }) });
}

/** A snapshot of every count this relay has collected since it started (or was last reset). */
export function relayStats(): RelayStats {
  return JSON.parse(JSON.stringify(stats)) as RelayStats;
}

/** Forgets tokens and counters, for a clean test run. Does not stop a running relay. */
export function __resetRelayForTests(): void {
  tokens = new Map();
  stats = emptyStats();
}

export interface StartRelayOptions {
  /**
   * Lets the relay talk to home-network and loopback destinations. Tests only: the relay a
   * person runs always guards the destination, like the door does.
   */
  allowPrivate?: boolean;
  port?: number;
}

/**
 * Start the relay on 127.0.0.1 (port 0 unless given). Idempotent: a second call returns the
 * relay that is already running.
 */
export async function startRelay(opts: StartRelayOptions = {}): Promise<{ port: number; stop(): Promise<void> }> {
  if (running !== null) return { port: running.port, stop: stopRelay };
  const listener = listen("127.0.0.1", opts.port ?? 0, false);
  await Promise.resolve(); // let the bind land before the port is read
  running = { listener, port: listener.port, allowPrivate: opts.allowPrivate ?? false };
  return { port: listener.port, stop: stopRelay };
}

function listen(hostname: string, port: number, strictOnly: boolean): Bun.TCPSocketListener<ClientData> {
  return Bun.listen<ClientData>({
    hostname,
    port,
    socket: {
      open(socket) {
        socket.data = { chunks: [], headDone: false, peer: null, routeName: null, ...(strictOnly ? { strictOnly: true } : {}) };
      },
      data(socket, arrayBuffer) {
        onData(socket, new Uint8Array(arrayBuffer)).catch(() => undefined);
      },
      drain(socket) {
        flushPump(socket);
      },
      close(socket) {
        // The program hung up: the upstream goes with it, however it ends.
        if (socket.data !== null) { socket.data.closed = true; socket.data.ticket?.release(); }
        coveredClients.delete(socket);
        if (socket.data !== null && socket.data.peer !== null) destroyQuietly(socket.data.peer);
      },
      error() {},
    },
  });
}

/**
 * A second listener for one browser session, on the address its machine can reach (the sandbox
 * gateway). It serves only exactly matching strict tokens, so nothing else reaches the relay
 * through it. Needs the main relay running (it shares its rules and counters).
 */
export async function startSessionListener(hostname: string, port = 0): Promise<{ port: number; stop(): void }> {
  if (running === null) throw new Error("The relay is not running, so a browser session has no proxy. Start the relay first.");
  const listener = listen(hostname, port, true);
  await Promise.resolve();
  return { port: listener.port, stop: () => { listener.stop(true); } };
}

async function stopRelay(): Promise<void> {
  if (running === null) return;
  const { listener } = running;
  running = null;
  listener.stop(true);
  await Promise.resolve();
}

function allowsPrivateHere(): boolean {
  return running?.allowPrivate ?? false;
}

function utf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function latin1(bytes: Uint8Array): string {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return text;
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum: number, chunk) => sum + chunk.byteLength, 0);
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return all;
}

function destroyQuietly(socket: AnySocket | null): void {
  if (socket === null) return;
  try {
    socket.terminate();
  } catch {
    // Already gone.
  }
}

function endQuietly(socket: AnySocket | null): void {
  if (socket === null) return;
  try {
    socket.shutdown(true);
  } catch {
    // Already gone.
  }
}

/** Write to a socket, keeping the unwritten tail in a queue and pausing the source if need be. */
function sendTo(target: AnySocket, chunk: Uint8Array, direction: "in" | "out", source: AnySocket | null): void {
  if (chunk.byteLength === 0) return;
  if (direction === "in") stats.bytesIn += chunk.byteLength;
  else stats.bytesOut += chunk.byteLength;
  // The relay's in direction is bytes returned to the program; out is bytes it sent.
  recordRelayBytes(target.data?.routeName ?? null, direction, chunk.byteLength);
  let pump = pumps.get(target);
  if (pump === undefined) {
    pump = { queue: [], paused: null };
    pumps.set(target, pump);
  }
  if (pump.queue.length > 0) {
    pump.queue.push(chunk);
  } else {
    const written = target.write(chunk);
    if (written >= 0 && written < chunk.byteLength) pump.queue.push(chunk.slice(written));
  }
  if (source !== null && pump.queue.length >= PAUSE_AFTER_QUEUED && pump.paused === null) {
    pump.paused = source;
    source.pause();
  }
}

/** Called from the drain handler: push the queue out, resume the source when empty. */
function flushPump(target: AnySocket): void {
  const pump = pumps.get(target);
  if (pump === undefined) return;
  while (pump.queue.length > 0) {
    const chunk = pump.queue[0]!;
    const written = target.write(chunk);
    if (written === -1) {
      pump.queue.length = 0;
      break;
    }
    if (written < chunk.byteLength) {
      pump.queue[0] = chunk.slice(written);
      return;
    }
    pump.queue.shift();
  }
  if (pump.paused !== null) {
    const source = pump.paused;
    pump.paused = null;
    source.resume();
  }
}

/** Answer with a relay-made response, count it as a failure, and close. */
function answer(socket: ClientSocket, status: number, reason: string, message: string, routeName: string): void {
  const body = `${message}\n`;
  const text =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    (status === 407 ? 'Proxy-Authenticate: Basic realm="maipai-relay"\r\n' : "") +
    `Content-Type: text/plain\r\nContent-Length: ${body.length}\r\n` +
    `${EGRESS_HEADER}: ${routeName}\r\nConnection: close\r\n\r\n${body}`;
  countRequest(routeName, true);
  if (socket.data !== null) socket.data.routeName = routeName;
  sendTo(socket, utf8(text), "out", null);
  setTimeout(() => endQuietly(socket), 50)?.unref?.();
}

/** Read one client connection: collect the head, then forward raw bytes through the tunnel. */
async function onData(client: ClientSocket, incoming: Uint8Array): Promise<void> {
  const data = client.data;
  if (data === null) return;
  if (data.headDone) {
    // Tunnel or forwarded request: pass the bytes along.
    let bytes = incoming;
    if (data.bodyLeft !== undefined) {
      bytes = incoming.subarray(0, data.bodyLeft);
      data.bodyLeft -= bytes.byteLength;
      if (bytes.byteLength === 0) return;
    }
    if (data.peer !== null) sendTo(data.peer, bytes, "out", client);
    return;
  }
  const size = data.chunks.reduce((sum: number, chunk) => sum + chunk.byteLength, 0) + incoming.byteLength;
  if (size > MAX_HEAD_BYTES) {
    answer(client, 431, "Request Header Fields Too Large", HEAD_TOO_LARGE_MESSAGE, DIRECT);
    return;
  }
  data.chunks.push(incoming);
  const text = latin1(concat(data.chunks));
  const cut = text.indexOf("\r\n\r\n");
  if (cut === -1) return;
  data.headDone = true;
  await handleHead(client, text.slice(0, cut), text.slice(cut + 4));
}

interface ParsedHead {
  method: string;
  target: string;
  headers: Map<string, string>;
}

function parseHead(headText: string): ParsedHead | null {
  const lines = headText.split("\r\n");
  const requestLine = (lines[0] ?? "").split(" ");
  if (requestLine.length < 3) return null;
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const at = line.indexOf(":");
    if (at > 0) headers.set(line.slice(0, at).toLowerCase(), line.slice(at + 1).trim());
  }
  return { method: requestLine[0]!, target: requestLine[1]!, headers };
}

/** Split `user:password` out of a Basic Proxy-Authorization value. */
function basicParts(header: string | undefined): { username: string; password: string } | null {
  if (header === undefined) return null;
  const match = /^Basic\s+(\S+)$/i.exec(header);
  if (match === null) return null;
  const decoded = Buffer.from(match[1]!, "base64").toString("latin1");
  const at = decoded.indexOf(":");
  if (at === -1) return null;
  return { username: decoded.slice(0, at), password: decoded.slice(at + 1) };
}

/** The route chosen for one request, with the name for the reply header. */
type Chosen =
  | { kind: "direct"; routeName: string }
  | { kind: "route"; route: EgressRoute; routeName: string };

/**
 * The rules, in the door's order: guard the destination, then resolve the route.
 * Returns null when a refusal was already answered.
 */
function choosePath(client: ClientSocket, host: string, auth: ClientAuth, token: TokenRecord): Chosen | null {
  const refused = siteRefusal(host, token);
  if (refused !== null) {
    answer(client, 403, "Forbidden", refused, DIRECT);
    return null;
  }
  const problem = checkRouteTarget(`http://${host}/`);
  if (problem !== null && !allowsPrivateHere()) {
    answer(client, 403, "Forbidden", PRIVATE_MESSAGE, DIRECT);
    return null;
  }
  const call = auth.username !== "" ? auth.username : token.defaultEgress;
  let route: "direct" | EgressRoute;
  try {
    route = resolveEgress({
      ...(call === undefined ? {} : { call }),
      purpose: token.purpose,
      host,
      ...loadForResolve(),
    }).route;
  } catch (error) {
    if (error instanceof EgressError) {
      answer(client, 403, "Forbidden", error.message, call ?? DIRECT);
      return null;
    }
    throw error;
  }
  if (route === DIRECT) return { kind: "direct", routeName: DIRECT };
  return { kind: "route", route, routeName: route.name };
}

/** Open connections to covered hosts, so a new stop can end the ones on its route. */
const coveredClients = new Set<ClientSocket>();
onServiceStop((group, exit) => {
  for (const client of [...coveredClients]) {
    const ticket = client.data.ticket;
    if (ticket?.group === group && ticket.exit === exit) endQuietly(client);
  }
});

/** SERVICE-WALL-01: ask the wall before a covered connection leaves. The ticket rides on the client's socket. False means answered. */
async function admit(client: ClientSocket, host: string, path: Chosen, token: TokenRecord): Promise<boolean> {
  try {
    const ticket = await serviceWall().begin({
      host,
      purpose: token.wallPurpose ?? token.purpose,
      exit: path.kind === "direct" ? DIRECT : path.route.id,
      background: token.background ?? true,
      personStarted: token.personStarted ?? false,
      owner: token,
    });
    if (ticket !== null) {
      (token.covered ??= new Set()).add(ticket.group);
      client.data.ticket = ticket;
      coveredClients.add(client);
      // The program hung up while this one waited for its turn.
      if (client.data.closed === true) { ticket.release(); return false; }
    }
    return true;
  } catch (error) {
    if (!(error instanceof EgressError)) throw error;
    token.refusal = error.message;
    answer(client, 403, "Forbidden", error.message, path.routeName);
    return false;
  }
}

/**
 * A forwarder that names the route inside the response head. The first block coming back
 * from the upstream gets `x-maipai-egress` inserted, so the program (and our logs) can see
 * which route carried it. Bytes after the head pass through untouched.
 */
function injectEgressHeader(
  client: ClientSocket,
  peer: PeerSocket,
  routeName: string,
  route: EgressRoute | null,
  onHead?: (status: number, location: string | null) => void,
): (chunk: Uint8Array) => void {
  let headText = "";
  let settled = false;
  return (chunk: Uint8Array): void => {
    if (settled) {
      sendTo(client, chunk, "in", peer);
      return;
    }
    headText += latin1(chunk);
    const cut = headText.indexOf("\r\n\r\n");
    if (cut === -1) {
      if (headText.length > MAX_HEAD_BYTES) {
        // Too big to name a head: hand it over as it came.
        settled = true;
        const held = utf8(headText);
        headText = "";
        sendTo(client, held, "in", peer);
      }
      return;
    }
    settled = true;
    const headPart = headText.slice(0, cut);
    const tailPart = headText.slice(cut + 4);
    headText = "";
    onHead?.(Number(/^HTTP\/1\.\d (\d{3})/.exec(headPart)?.[1] ?? "0"), /\r\nlocation:\s*([^\r\n]+)/i.exec(headPart)?.[1] ?? null);
    // A route's proxy refusing the login is our message to tell, not the proxy's:
    // answer 403 in our words and mark the route as needing its login again.
    if (route !== null && /^HTTP\/1\.\d 407/.test(headPart)) {
      setRouteState(route.id, "needs_login");
      destroyQuietly(peer);
      answer(client, 403, "Forbidden", LOGIN_REFUSED_MESSAGE, routeName);
      return;
    }
    const text = headPart.startsWith("HTTP/")
      ? `${headPart}\r\n${EGRESS_HEADER}: ${routeName}\r\n\r\n${tailPart}`
      : `${headPart}\r\n\r\n${tailPart}`;
    sendTo(client, utf8(text), "in", peer);
  };
}

/** Send a peer's held bytes onward now that the forwarder is known. */
function setForward(peer: PeerSocket, forward: (chunk: Uint8Array) => void): void {
  const data = peer.data;
  if (data === null) return;
  data.forward = forward;
  const held = data.pending.splice(0, data.pending.length);
  for (const chunk of held) forward(chunk);
}

/** Open one upstream socket. Its bytes wait in `pending` until `setForward` runs. */
async function openPeer(host: string, port: number): Promise<PeerSocket | null> {
  const peerData: PeerData = { forward: null, pending: [], client: null, handshaking: false, settled: false, routeName: null };
  try {
    return await Bun.connect<PeerData>({
      hostname: host,
      port,
      data: peerData,
      socket: {
        open() {},
        data(peer, arrayBuffer) {
          const chunk = new Uint8Array(arrayBuffer);
          const data = peer.data;
          if (data === null) return;
          if (data.forward === null) data.pending.push(chunk);
          else data.forward(chunk);
        },
        drain(peer) {
          flushPump(peer);
        },
        close(peer) {
          const data = peer.data;
          if (data === null || data.client === null) return;
          if (data.handshaking && !data.settled) return; // the handshake path answers the client itself
          endQuietly(data.client);
        },
        error() {},
      },
    });
  } catch {
    return null;
  }
}

function proxyAddress(url: string): { host: string; port: number } {
  const parsed = new URL(url);
  const port = parsed.port === "" ? (parsed.protocol === "https:" ? 443 : 80) : Number(parsed.port);
  return { host: parsed.hostname, port };
}

/**
 * The Proxy-Authorization line for the route's proxy. The route's stored login goes out
 * only when the program echoed back the token it was given (programs may rewrite it on
 * the way: a password longer than the user name still reads as that opaque token). A
 * short hand-typed password is the program's own credential attempt and travels to the
 * route untouched. Never shown back to the client.
 */
function proxyAuthHeader(route: EgressRoute, auth: ClientAuth): string {
  if (!auth.echoed && auth.password.length <= auth.username.length) {
    const code = Buffer.from(`${auth.username}:${auth.password}`).toString("base64");
    return `Proxy-Authorization: Basic ${code}`;
  }
  const login = internalLogin(route.id);
  if (login === null) return "";
  const code = Buffer.from(`${login.username}:${login.password}`).toString("base64");
  return `Proxy-Authorization: Basic ${code}`;
}

/** Header names in their canonical spelling, like the door does. */
function canonicalHeaderName(name: string): string {
  return name
    .split("-")
    .map((part) => (part === "" ? "" : part[0]!.toUpperCase() + part.slice(1)))
    .join("-");
}

function isAddressLiteral(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
}

/** One address for a name, IPv4 first: many home networks have no working IPv6 route, and a name's first answer is often IPv6. */
async function preferV4(host: string): Promise<{ address: string; family: number }> {
  const all = await lookup(host, { all: true });
  const v4 = all.find((entry) => entry.family === 4);
  const picked = v4 ?? all[0];
  if (picked === undefined) throw new Error("no address");
  return picked;
}

/** The direct path's address: the host itself, or one guarded lookup away. Null means answered. */
async function directAddress(client: ClientSocket, host: string, routeName: string): Promise<string | null> {
  if (isAddressLiteral(host)) return host;
  if (allowsPrivateHere()) {
    // Tests point at loopback names too; still resolve, because we connect to the answer.
    try {
      return (await preferV4(host)).address;
    } catch {
      answer(client, 403, "Forbidden", NO_NAME_MESSAGE, routeName);
      return null;
    }
  }
  try {
    const found = await preferV4(host);
    const url = `http://${found.address.includes(":") ? `[${found.address}]` : found.address}/`;
    if (checkRouteTarget(url) !== null) {
      answer(client, 403, "Forbidden", PRIVATE_MESSAGE, routeName);
      return null;
    }
    return found.address;
  } catch {
    answer(client, 403, "Forbidden", NO_NAME_MESSAGE, routeName);
    return null;
  }
}

/** Handle one complete client request head. */
async function handleHead(client: ClientSocket, headText: string, rest: string): Promise<void> {
  const parsed = parseHead(headText);
  if (parsed === null) {
    answer(client, 400, "Bad Request", BAD_REQUEST_MESSAGE, DIRECT);
    return;
  }
  const auth = basicParts(parsed.headers.get("proxy-authorization"));
  if (auth === null) {
    answer(client, 407, "Proxy Authentication Required", TOKEN_MESSAGE, DIRECT);
    return;
  }
  // Exact token first. Programs rewrite the password they are given (yt-dlp, ffmpeg and
  // friends each normalise the proxy URL their own way), so a password we do not know
  // falls back to the most recently issued live token; the relay only ever serves the
  // programs this Stack started, on loopback. No live token at all means 407.
  const exact = tokens.get(auth.password);
  let token = exact;
  if (client.data.strictOnly === true && (exact === undefined || exact.strict !== true)) {
    answer(client, 407, "Proxy Authentication Required", TOKEN_MESSAGE, DIRECT);
    return;
  }
  if (token === undefined) {
    // Strict (browser) tokens are skipped: a browser session never inherits another
    // session's route or site lists, and nothing inherits a browser's.
    const candidates = [...tokens.values()].filter((record) => record.strict !== true).reverse();
    token = candidates.find((record) => record.background !== false) ?? candidates[0];
  }
  if (token === undefined) {
    answer(client, 407, "Proxy Authentication Required", TOKEN_MESSAGE, DIRECT);
    return;
  }
  const clientAuth: ClientAuth = {
    username: auth.username,
    password: auth.password,
    echoed: exact !== undefined,
  };
  if (parsed.method === "CONNECT") {
    await handleConnect(client, parsed, clientAuth, token, rest);
    return;
  }
  await handleAbsolute(client, parsed, clientAuth, token, rest);
}

/** The CONNECT head sent to the next hop: the client's own, with proxy headers swapped. */
function tunnelHead(parsed: ParsedHead, authLine: string): string {
  const lines = [`CONNECT ${parsed.target} HTTP/1.1`];
  let sawHost = false;
  for (const [name, value] of parsed.headers) {
    const lower = name.toLowerCase();
    if (lower === "proxy-authorization" || lower === "proxy-connection") continue;
    if (lower === "host") sawHost = true;
    lines.push(`${canonicalHeaderName(name)}: ${value}`);
  }
  if (!sawHost) lines.push(`Host: ${parsed.target}`);
  if (authLine !== "") lines.push(authLine);
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/** CONNECT: open the path, answer 200 Connection Established, then pipe bytes both ways. */
async function handleConnect(
  client: ClientSocket,
  parsed: ParsedHead,
  auth: ClientAuth,
  token: TokenRecord,
  rest: string,
): Promise<void> {
  const authority = parsed.target;
  const at = authority.lastIndexOf(":");
  const host = at === -1 ? authority : authority.slice(0, at);
  const port = at === -1 ? 443 : Number(authority.slice(at + 1));
  if (!Number.isFinite(port) || port <= 0 || port > 65_535) {
    answer(client, 400, "Bad Request", BAD_REQUEST_MESSAGE, DIRECT);
    return;
  }
  const path = choosePath(client, host, auth, token);
  if (path === null) return;
  if (!(await admit(client, host, path, token))) return;
  const establish = (): void => {
    const text = `HTTP/1.1 200 Connection Established\r\n${EGRESS_HEADER}: ${path.routeName}\r\n\r\n`;
    countRequest(path.routeName, false);
    client.data.routeName = path.routeName;
    if (token.strict === true) client.data.ticket?.opened();
    sendTo(client, utf8(text), "out", null);
  };
  // Where the CONNECT goes: the destination itself when direct (it answers like any proxy-
  // aware server), or the route's proxy with the route's own login when routed.
  let address = host;
  let connectPort = port;
  let connectHead = tunnelHead(parsed, "");
  if (path.kind === "route") {
    const proxy = proxyAddress(path.route.url);
    address = proxy.host;
    connectPort = proxy.port;
    connectHead = tunnelHead(parsed, proxyAuthHeader(path.route, auth));
  } else {
    const found = await directAddress(client, host, path.routeName);
    if (found === null) return;
    address = found;
  }
  const peer = await openPeer(address, connectPort);
  if (peer === null) {
    if (path.kind === "route") {
      noteProxyFailure(path.route.id);
      answer(client, 503, "Service Unavailable", downMessage(path.route.name), path.routeName);
    } else {
      client.data.ticket?.failed();
      answer(client, 502, "Bad Gateway", NO_ANSWER_MESSAGE, path.routeName);
    }
    return;
  }
  if (peer.data !== null) {
    peer.data.client = client;
    peer.data.handshaking = true;
  }
  client.data.peer = peer;
  const route = path.kind === "route" ? path.route : null;
  if (route === null) {
    // A direct tunnel goes to the destination itself, which is a web server and not a proxy: it never answers a CONNECT.
    // Answer the program ourselves, then splice the bytes both ways.
    if (peer.data !== null) { peer.data.settled = true; peer.data.handshaking = false; }
    establish();
    setForward(peer, (incoming) => sendTo(client, incoming, "in", peer));
    return;
  }
  // Watch the next hop's own answer; when it is good, the tunnel belongs to the client.
  let peerText = "";
  const settleBad = (status: number, reason: string, message: string): void => {
    if (peer.data !== null) peer.data.settled = true;
    destroyQuietly(peer);
    answer(client, status, reason, message, path.routeName);
  };
  const onHandshake = (chunk: Uint8Array): void => {
    if (peer.data !== null && peer.data.settled) return;
    peerText += latin1(chunk);
    const cut = peerText.indexOf("\r\n\r\n");
    if (cut === -1) return;
    const statusText = peerText.slice(0, cut).split("\r\n")[0] ?? "";
    const tail = peerText.slice(cut + 4);
    const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(statusText)?.[1] ?? "0");
    if (route !== null && status === 407) setRouteState(route.id, "needs_login");
    if (status < 200 || status > 299) {
      if (route === null) {
        settleBad(502, "Bad Gateway", NO_ANSWER_MESSAGE);
      } else {
        settleBad(
          status === 407 ? 403 : 502,
          status === 407 ? "Forbidden" : "Bad Gateway",
          status === 407 ? LOGIN_REFUSED_MESSAGE : refusedMessage(route.name),
        );
      }
      return;
    }
    if (peer.data !== null) {
      peer.data.settled = true;
      peer.data.handshaking = false;
    }
    if (route !== null) noteProxySuccess(route.id);
    establish();
    setForward(peer, (incoming) => sendTo(client, incoming, "in", peer));
    if (tail !== "") sendTo(client, utf8(tail), "in", peer);
  };
  setForward(peer, onHandshake);
  sendTo(peer, utf8(connectHead), "out", null);
  // Bytes the program pushed before the tunnel was up started too early: the next hop has
  // no use for them before its own CONNECT answer, so they are dropped.
}

/** Absolute-form request (plain http): forward with the proxy headers removed. */
async function handleAbsolute(
  client: ClientSocket,
  parsed: ParsedHead,
  auth: ClientAuth,
  token: TokenRecord,
  rest: string,
): Promise<void> {
  let target: URL;
  try {
    target = new URL(parsed.target);
  } catch {
    answer(client, 400, "Bad Request", BAD_REQUEST_MESSAGE, DIRECT);
    return;
  }
  if (target.protocol !== "http:") {
    answer(client, 400, "Bad Request", NOT_HTTP_MESSAGE, DIRECT);
    return;
  }
  const host = target.hostname;
  const port = target.port === "" ? 80 : Number(target.port);
  const path = choosePath(client, host, auth, token);
  if (path === null) return;
  if (!(await admit(client, host, path, token))) return;

  // Rebuild the request: proxy headers off, the route's login on. A direct hop speaks
  // origin-form to the server; through a route the absolute address stays, as any proxy
  // expects. The reply gets the egress header added before the client sees it.
  const originForm = `${parsed.method} ${target.pathname}${target.search} HTTP/1.1`;
  const absoluteForm = `${parsed.method} ${parsed.target} HTTP/1.1`;
  const lines: string[] = [path.kind === "route" ? absoluteForm : originForm];
  for (const [name, value] of parsed.headers) {
    const lower = name.toLowerCase();
    if (lower === "proxy-authorization" || lower === "proxy-connection" || lower === "connection") continue;
    lines.push(`${canonicalHeaderName(name)}: ${value}`);
  }
  lines.push("Connection: close");
  client.data.bodyLeft = Number(parsed.headers.get("content-length")) || 0;
  const extra = path.kind === "route" ? proxyAuthHeader(path.route, auth) : "";
  if (extra !== "") lines.push(extra);
  // Bytes the program pushed right behind the request head started too early for a one-
  // shot exchange like this one; they are dropped, like the CONNECT path does.
  const request = utf8(`${lines.join("\r\n")}\r\n\r\n`);

  const forwardThrough = (peer: PeerSocket): void => {
    if (peer.data !== null) peer.data.client = client;
    client.data.routeName = path.routeName;
    if (peer.data !== null) peer.data.routeName = path.routeName;
    client.data.peer = peer;
    setForward(peer, injectEgressHeader(client, peer, path.routeName, path.kind === "route" ? path.route : null, (status, location) => { client.data.ticket?.reply(status, parsed.target, location); }));
    sendTo(peer, request, "out", client);
    countRequest(path.routeName, false);
  };
  if (path.kind === "route") {
    const proxy = proxyAddress(path.route.url);
    const peer = await openPeer(proxy.host, proxy.port);
    if (peer === null) {
      noteProxyFailure(path.route.id);
      answer(client, 503, "Service Unavailable", downMessage(path.route.name), path.routeName);
      return;
    }
    noteProxySuccess(path.route.id);
    forwardThrough(peer);
    return;
  }
  const address = await directAddress(client, host, path.routeName);
  if (address === null) return;
  const peer = await openPeer(address, port);
  if (peer === null) {
    client.data.ticket?.failed();
    answer(client, 502, "Bad Gateway", NO_ANSWER_MESSAGE, path.routeName);
    return;
  }
  forwardThrough(peer);
}

/** Issue a token for one program the Stack starts. revoke() kills it (the process exited). */
export function issueRelayToken(opts: {
  purpose: string;
  wallPurpose?: string;
  egress?: string;
  /** Exact-match identity only, no fallback either way. Used for browser sessions. */
  strict?: boolean;
  allowHosts?: string[];
  denyHosts?: string[];
  background?: boolean;
  personStarted?: boolean;
}): { proxyUrl: string; revoke(): void; covered(): ServiceGroup[]; refusal(): string | null } {
  if (running === null) {
    throw new Error("The relay is not running, so no token has an address. Start the relay first.");
  }
  const token = crypto.randomUUID();
  const record: TokenRecord = {
    purpose: opts.purpose,
    ...(opts.wallPurpose === undefined ? {} : { wallPurpose: opts.wallPurpose }),
    ...(opts.egress === undefined ? {} : { defaultEgress: opts.egress }),
    ...(opts.strict === true ? { strict: true } : {}),
    ...(opts.allowHosts === undefined ? {} : { allowHosts: opts.allowHosts }),
    ...(opts.denyHosts === undefined ? {} : { denyHosts: opts.denyHosts }),
    ...(opts.background === undefined ? {} : { background: opts.background }),
    ...(opts.personStarted === undefined ? {} : { personStarted: opts.personStarted }),
  };
  tokens.set(token, record);
  // With no explicit route and exactly one configured, that route is what the program
  // will get, so name it in the address.
  const routes = listRoutes();
  const routePart = opts.egress ?? (routes.length === 1 && routes[0] !== undefined ? routes[0].name : "");
  return {
    // The user name carries the route; the password is the unguessable token for this process.
    proxyUrl: `http://${routePart}:${token}@127.0.0.1:${running.port}`,
    revoke: () => {
      tokens.delete(token);
    },
    covered: () => [...(record.covered ?? [])],
    refusal: () => record.refusal ?? null,
  };
}
