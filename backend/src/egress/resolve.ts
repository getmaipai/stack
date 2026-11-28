// Route resolution: the order every caller follows to pick a route.
// Plan: docs/plans/egress-routes-2026-11-28.md ("Model", "Resolution order").
import {
  DIRECT,
  egressError,
  EGRESS_PURPOSES,
  hostMatches,
  isPurpose,
  type EgressRoute,
  type EgressRule,
} from "./types";

// Purpose labels for the strict-lock message, from the registry.
const EGRESS_PURPOSE_LABELS: Record<string, string> = Object.fromEntries(
  EGRESS_PURPOSES.map((purpose) => [purpose.id, purpose.label]),
);

export interface ResolveInput {
  /** The call's own egress: a route name, a route id, or "direct". */
  call?: string;
  purpose: string;
  /** The job kind's default purpose, used when this purpose has no rule. */
  jobDefaultPurpose?: string;
  /** The destination host, when it is known before connecting. */
  host?: string;
  routes: EgressRoute[];
  rules: EgressRule[];
}

export interface ResolvedEgress {
  route: "direct" | EgressRoute;
  rule: "call" | "host" | "purpose" | "default";
  matched?: string;
}

/** Turn a route name or route id into a route record, or refuse with unknown_route. */
function findRoute(ref: string, routes: EgressRoute[]): EgressRoute {
  const route = routes.find((candidate) => candidate.name === ref) ??
    routes.find((candidate) => candidate.id === ref);
  if (route === undefined) throw egressError("unknown_route", { name: ref });
  return route;
}

/** A rule's route, or unknown_route when it names a missing route. Never direct. */
function ruleRoute(rule: EgressRule, routes: EgressRoute[]): "direct" | EgressRoute {
  if (rule.route === DIRECT) return DIRECT;
  return findRoute(rule.route, routes);
}

function usableRoute(route: "direct" | EgressRoute): "direct" | EgressRoute {
  if (route !== DIRECT && route.paused) throw egressError("route_paused", { name: route.name });
  return route;
}

/** True when a rule's route and a call's route name the same thing (by name or by id). */
function sameRoute(ruleRouteRef: string, callRef: string, routes: EgressRoute[]): boolean {
  if (ruleRouteRef === callRef) return true;
  if (ruleRouteRef === DIRECT || callRef === DIRECT) return false;
  const lookup = (ref: string): string | null => {
    const route = routes.find((candidate) => candidate.name === ref) ??
      routes.find((candidate) => candidate.id === ref);
    return route?.id ?? null;
  };
  const left = lookup(ruleRouteRef);
  return left !== null && left === lookup(callRef);
}

/** Pick the route for one call, in the plan's order. Throws EgressError to refuse. */
export function resolveEgress(input: ResolveInput): ResolvedEgress {
  const { call, purpose, jobDefaultPurpose, host, routes, rules } = input;
  if (!isPurpose(purpose)) throw egressError("unknown_purpose", { purpose });

  // 1. The call's own egress, unless a strict rule for this purpose locks it away.
  if (call !== undefined) {
    const strictRule = rules.find(
      (rule) => rule.match.kind === "purpose" && rule.match.purpose === purpose
        && rule.strict && !sameRoute(rule.route, call, routes),
    );
    if (strictRule !== undefined) {
      const locked = strictRule.route === DIRECT
        ? DIRECT
        : findRoute(strictRule.route, routes).name;
      const label = EGRESS_PURPOSE_LABELS[purpose] ?? purpose;
      throw egressError("egress_locked", { purpose: label, name: locked });
    }
    if (call === DIRECT) return { route: DIRECT, rule: "call" };
    return { route: usableRoute(findRoute(call, routes)), rule: "call" };
  }

  // 2. A host rule for the destination: exact wins, then the longest suffix.
  if (host !== undefined) {
    let best: { rule: EgressRule; length: number } | undefined;
    for (const rule of rules) {
      if (rule.match.kind !== "host") continue;
      const match = hostMatches(rule.match.pattern, host);
      if (match === null) continue;
      if (match === "exact") {
        best = { rule, length: Number.MAX_SAFE_INTEGER };
        break;
      }
      const length = rule.match.pattern.length;
      if (best === undefined || length > best.length) best = { rule, length };
    }
    if (best !== undefined) {
      return {
        route: usableRoute(ruleRoute(best.rule, routes)),
        rule: "host",
        matched: best.rule.match.kind === "host" ? best.rule.match.pattern : undefined,
      };
    }
  }

  // 3. The purpose rule, else the job kind's default purpose rule.
  const purposeNames = [purpose];
  if (jobDefaultPurpose !== undefined) {
    if (!isPurpose(jobDefaultPurpose)) throw egressError("unknown_purpose", { purpose: jobDefaultPurpose });
    purposeNames.push(jobDefaultPurpose);
  }
  for (const name of purposeNames) {
    const rule = rules.find(
      (candidate) => candidate.match.kind === "purpose" && candidate.match.purpose === name,
    );
    if (rule !== undefined) {
      return { route: usableRoute(ruleRoute(rule, routes)), rule: "purpose", matched: name };
    }
  }

  // 4. The default rule; no default rule in the list means direct.
  const fallback = rules.find((rule) => rule.match.kind === "default");
  if (fallback === undefined) return { route: DIRECT, rule: "default" };
  return { route: usableRoute(ruleRoute(fallback, routes)), rule: "default" };
}
