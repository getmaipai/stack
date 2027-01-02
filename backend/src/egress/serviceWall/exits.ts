import { loadForResolve, listRoutes } from "../store";
import { DIRECT, egressError, hostMatches, type EgressRoute, type EgressRule } from "../types";
import { serviceWall } from "./wall";
import { exit_share, limits } from "./record";

export interface ChooseExitInput { purpose: "youtube" | "youtube.save" | "youtube.check"; host?: string; call?: string; background: boolean }
export interface ChosenExit { route: "direct" | EgressRoute; strict: boolean; rule: string | null }

function name(route: "direct" | EgressRoute): string { return route === DIRECT ? DIRECT : route.name; }
function id(route: "direct" | EgressRoute): string { return route === DIRECT ? DIRECT : route.id; }
function matchedRule(purpose: string, host: string | undefined, rules: EgressRule[]): EgressRule | undefined {
  if (host) {
    const matches = rules.filter((rule) => rule.match.kind === "host" && hostMatches(rule.match.pattern, host) !== null);
    if (matches.length) return matches.sort((a, b) => b.match.kind === "host" ? b.match.pattern.length - (a.match.kind === "host" ? a.match.pattern.length : 0) : 0)[0];
  }
  return rules.find((rule) => rule.match.kind === "purpose" && rule.match.purpose === purpose);
}
function findExit(ref: string, routes: EgressRoute[]): "direct" | EgressRoute {
  if (ref === DIRECT) return DIRECT;
  const route = routes.find((entry) => entry.id === ref || entry.name === ref);
  if (!route) throw egressError("unknown_route", { name: ref });
  if (route.paused) throw egressError("route_paused", { name: route.name });
  return route;
}
function healthyOrder(routes: EgressRoute[], wall = serviceWall()): EgressRoute[] {
  return [...routes].filter((route) => !route.paused && wall.stoppedUntil("youtube", route.id) === null)
    .sort((a, b) => wall.health(b.id) - wall.health(a.id));
}
function hasShare(route: EgressRoute, wall = serviceWall()): boolean {
  const status = wall.exits().find((entry) => entry.exit === route.id);
  if (!status) return true;
  const active = loadForResolve().routes.filter((entry) => !entry.paused).length + 1;
  const cap = Math.floor(limits.daily_cap_household * (active >= 2 ? exit_share : 1));
  return status.today < cap;
}

/** Pick one exit for one YouTube job. Call egresses are pinned; automatic choices remain stateless. */
export function chooseYouTubeExit(input: ChooseExitInput): ChosenExit {
  const { routes, rules } = loadForResolve();
  const wall = serviceWall();
  if (input.call !== undefined) {
    const chosen = findExit(input.call, routes);
    const rest = wall.stoppedUntil("youtube", id(chosen));
    if (rest !== null) {
      const alternate = input.background ? healthyOrder(routes, wall).find((route) => hasShare(route, wall)) : healthyOrder(routes, wall)[0];
      const hint = alternate ? " Ask again to use another route." : "";
      throw egressError("service_stopped", { message: `YouTube is resting on ${name(chosen)} until ${new Date(rest).toISOString()}.${hint}` });
    }
    return { route: chosen, strict: false, rule: "call" };
  }
  const hostRule = matchedRule(input.purpose, input.host, rules);
  let rule = hostRule ?? rules.find((entry) => entry.match.kind === "purpose" && entry.match.purpose === input.purpose);
  if (!rule && input.background) rule = rules.find((entry) => entry.match.kind === "purpose" && entry.match.purpose === "media.fetch");
  if (!rule && input.background) {
    const inherited = rules.find((entry) => entry.match.kind === "purpose" && entry.match.purpose === "youtube");
    if (inherited && (inherited.route !== DIRECT || inherited.strict)) rule = inherited;
  }
  if (!rule && !input.background) rule = rules.find((entry) => entry.match.kind === "default");
  if (!rule && input.background) {
    const fallback = rules.find((entry) => entry.match.kind === "default");
    if (fallback && fallback.route !== DIRECT) rule = fallback;
  }
  const available = healthyOrder(routes, wall);
  const chosenRule = rule;
  if (chosenRule) {
    const preferred = findExit(chosenRule.route, routes);
    const rest = wall.stoppedUntil("youtube", id(preferred));
    if (rest === null) return { route: preferred, strict: chosenRule.strict, rule: chosenRule.match.kind };
    if (chosenRule.strict) throw egressError("service_stopped", { message: `YouTube is resting on ${name(preferred)} until ${new Date(rest).toISOString()}.` });
    const alternate = available.find((route) => route.id !== (preferred === DIRECT ? "" : preferred.id) && (!input.background || hasShare(route, wall)));
    if (alternate) return { route: alternate, strict: false, rule: chosenRule.match.kind };
    if (input.background) throw egressError("service_stopped", { message: `Every VPN exit is resting or spent; ${name(preferred)} is resting until ${new Date(rest).toISOString()}.` });
    throw egressError("service_stopped", { message: `YouTube is resting on ${name(preferred)} until ${new Date(rest).toISOString()}.` });
  }
  const directRest = wall.stoppedUntil("youtube", DIRECT);
  if (!input.background) {
    if (directRest === null) return { route: DIRECT, strict: false, rule: null };
    const alternate = available[0];
    if (alternate) return { route: alternate, strict: false, rule: null };
    throw egressError("service_stopped", { message: `YouTube is resting on the home connection until ${new Date(directRest).toISOString()}.` });
  }
  const pick = available.find((route) => hasShare(route, wall));
  if (pick) return { route: pick, strict: false, rule: null };
  if (routes.filter((route) => !route.paused).length === 0) return { route: DIRECT, strict: false, rule: null };
  const rests = routes.map((route) => wall.stoppedUntil("youtube", route.id)).filter((value): value is number => value !== null);
  const until = rests.length ? new Date(Math.min(...rests)).toISOString() : "after the daily cap resets";
  throw egressError("service_cap", { message: `Every VPN exit is resting or spent until ${until}. Ask again to use another route.` });
}
