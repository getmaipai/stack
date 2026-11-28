// The route test: four checks an admin can press, in plain words. The proxy answers, a
// site loads through it, the stored login is actually needed, and the proxy cannot see
// the home network. Gateway probing (the plan's second half of check 4) waits until the
// gateway address is read from the host; the home-address probe runs here.
// Plan: docs/plans/egress-routes-2026-11-28.md ("The route test", "Honest state").
import { checkRouteTarget } from "./guard";
import { egressFetch } from "./door";
import { getRoute, setRouteState, type EgressRouteView } from "./store";

export interface RouteTestCheck {
  id: "answers" | "loads" | "needs_login" | "home_network";
  label: string;
  ok: boolean;
  warning?: string;
  message: string;
  ms?: number;
}

export interface RouteTestResult {
  route: string;
  checks: RouteTestCheck[];
}

const OPEN_PROXY_WARNING =
  "Anyone on your home network can use this proxy. Set a user name and password on it.";
const HOME_NETWORK_WARNING =
  "This proxy can reach your home network. On gluetun, remove the home network from FIREWALL_OUTBOUND_SUBNETS.";
const DEFAULT_TEST_URL = "https://github.com/";
const ANSWER_LIMIT_MS = 5_000;
const LOAD_LIMIT_MS = 10_000;
const PROBE_LIMIT_MS = 4_000;

/** A plain fetch through the proxy with no login attached, redirects kept, for checks 3 and 4. */
async function bareFetch(url: string, proxyUrl: string, limitMs: number): Promise<Response> {
  return await fetch(url, {
    method: "HEAD",
    redirect: "manual",
    proxy: proxyUrl,
    signal: AbortSignal.timeout(limitMs),
  });
}

/** True when something accepts a TCP connection at host:port within the limit. */
async function tcpAnswers(host: string, port: number, limitMs: number): Promise<boolean> {
  const trying = Bun.connect<undefined>({ hostname: host, port, socket: { data(socket) { socket.end(); } } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), limitMs);
  });
  try {
    const outcome = await Promise.race([trying.then(() => "open" as const), deadline]);
    if (outcome === "open") return true;
    // Too late: close whatever eventually opens so nothing is left hanging.
    void trying.then((socket) => socket.end()).catch(() => undefined);
    return false;
  } catch {
    return false; // refused or unreachable, either way the proxy did not answer
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The proxy's host and port, defaults included, from the stored address. */
function proxyTarget(route: EgressRouteView): { host: string; port: number } {
  const url = new URL(route.url);
  const defaultPort = url.protocol === "https:" ? 443 : 80;
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port) === 0 || url.port === "" ? defaultPort : Number(url.port) };
}

/**
 * True when a proxy host sits inside the home network (private, loopback or link-local),
 * which is where a route could turn around and reach this computer again. The guard's own
 * ranges decide it, so the two never drift apart.
 */
export function proxyIsOnHomeNetwork(host: string): boolean {
  const clean = host.replace(/^\[|\]$/g, "");
  const target = clean.includes(":") ? `http://[${clean}]/` : `http://${clean}/`;
  return checkRouteTarget(target) !== null;
}

/** Check 4 in words: the skip its address earns, an answer through it, or plain silence. */
function homeNetworkCheck(host: string, probeAnswered: boolean): RouteTestCheck {
  const label = "The proxy cannot see the home network";
  if (!proxyIsOnHomeNetwork(host)) {
    return { id: "home_network", label, ok: true, message: "Skipped: the proxy is not on a home network address." };
  }
  return probeAnswered
    ? { id: "home_network", label, ok: true, warning: HOME_NETWORK_WARNING, message: "The proxy's own home address answered through it." }
    : { id: "home_network", label, ok: true, message: "No home address answered. That is not proof the proxy cannot reach it." };
}

/**
 * Run the four checks against one route and record the honest state the test saw.
 * `allowPrivate` is for tests only; the HTTP route never passes it, so a private test
 * URL there is refused with private_target.
 */
export async function testRoute(
  routeId: string,
  opts?: { testUrl?: string; allowPrivate?: boolean },
): Promise<RouteTestResult> {
  const route = getRoute(routeId);
  const testUrl = opts?.testUrl ?? DEFAULT_TEST_URL;
  const allowPrivate = opts?.allowPrivate ?? false;
  if (!allowPrivate) {
    const problem = checkRouteTarget(testUrl);
    if (problem !== null) throw problem;
  }
  const { host, port } = proxyTarget(route);
  const checks: RouteTestCheck[] = [];
  const routedFetch = (url: string, limitMs: number): Promise<Response> =>
    egressFetch("route.test", url, {
      egress: route.id,
      method: "HEAD",
      allowPrivate: true,
      signal: AbortSignal.timeout(limitMs),
    });

  // 1. The proxy answers: a TCP connection to its own address within 5 seconds.
  const answeredAt = Date.now();
  const answered = await tcpAnswers(host, port, ANSWER_LIMIT_MS);
  checks.push({
    id: "answers",
    label: "The proxy answers",
    ok: answered,
    message: answered
      ? `The proxy for ${route.name} answered.`
      : `The proxy for ${route.name} did not answer within 5 seconds. Check that it is running, then press Test.`,
    ms: Date.now() - answeredAt,
  });
  // A proxy that never answered carries nothing, so nothing past check 1 is attempted:
  // checks 2 and 3 say they were not attempted, and check 4 falls back to what the
  // proxy's own address already tells us. The state records a proxy that is not there.
  if (!answered) {
    const notAttempted = `Not attempted: the proxy for ${route.name} did not answer.`;
    checks.push(
      { id: "loads", label: "A site loads through it", ok: false, message: notAttempted },
      { id: "needs_login", label: "The login is needed", ok: false, message: notAttempted },
      homeNetworkCheck(host, false),
    );
    setRouteState(route.id, "down");
    return { route: route.name, checks };
  }

  // 2. A site loads: one HEAD of the test URL through the route, 10 second limit.
  let state: "up" | "down" | "needs_login" = "up";
  const loadedAt = Date.now();
  try {
    await routedFetch(testUrl, LOAD_LIMIT_MS);
    checks.push({
      id: "loads", label: "A site loads through it", ok: true,
      message: `A site loaded through ${route.name}.`, ms: Date.now() - loadedAt,
    });
  } catch (error) {
    state = "up";
    const code = error instanceof Error && "code" in error ? String((error as { code?: unknown }).code) : "";
    if (code === "route_down") state = "down";
    if (code === "route_login_refused") state = "needs_login";
    checks.push({
      id: "loads", label: "A site loads through it", ok: false,
      message: error instanceof Error ? error.message : "The site did not load through this route.",
      ms: Date.now() - loadedAt,
    });
  }

  // 3. The login is needed: the same HEAD through the proxy without the stored login.
  if (!route.has_login) {
    checks.push({
      id: "needs_login", label: "The login is needed", ok: true,
      message: "No login is stored, so nothing to compare.",
    });
  } else {
    try {
      const response = await bareFetch(testUrl, route.url, LOAD_LIMIT_MS);
      await response.body?.cancel().catch(() => undefined);
      checks.push({
        id: "needs_login", label: "The login is needed", ok: true,
        warning: OPEN_PROXY_WARNING,
        message: "The proxy answered even with no login sent.",
      });
    } catch {
      checks.push({
        id: "needs_login", label: "The login is needed", ok: true,
        message: "The proxy refused a request with no login. That is what a login is for.",
      });
    }
  }

  // 4. The proxy cannot see the home network: ask it for its own home address through
  // itself. Any HTTP answer proves the path is open; silence is not proof of the reverse.
  // Gateway probing (this computer's gateway on ports 80 and 443) is not built yet.
  let probeAnswered = false;
  if (proxyIsOnHomeNetwork(host)) {
    try {
      const response = await routedFetch(`http://${host}:${port}/`, PROBE_LIMIT_MS);
      await response.body?.cancel().catch(() => undefined);
      probeAnswered = true;
    } catch {
      // Silence from the probe: worth saying, but it proves nothing on its own.
    }
  }
  checks.push(homeNetworkCheck(host, probeAnswered));

  setRouteState(route.id, state);
  return { route: route.name, checks };
}
