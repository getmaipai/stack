// A host may carry one trailing dot (the root label). The route-mode guard
// must strip it before the name checks, or `x.local.` reads as public.
// Plan: docs/plans/egress-routes-2026-11-28.md ("Security and privacy").
import { describe, expect, test } from "bun:test";
import { checkRouteTarget } from "@/egress/guard";
import { EgressError } from "@/egress/types";

const refused = (url: string): EgressError => {
  const problem = checkRouteTarget(url);
  if (problem === null) throw new Error(`expected a refusal for ${url}`);
  return problem;
};

describe("checkRouteTarget with a trailing dot", () => {
  test("home-network names with a trailing dot are refused", () => {
    for (const url of ["http://x.local./", "http://localhost./", "http://a.internal./", "http://printer./"]) {
      const problem = refused(url);
      expect(problem.code).toBe("private_target");
      expect(problem.status).toBe(422);
    }
  });

  test("a public name with a trailing dot is allowed", () => {
    expect(checkRouteTarget("http://example.com./")).toBe(null);
  });
});
