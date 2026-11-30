import { expect, test } from "bun:test";
import { goodToKnow, needsAttention } from "./attention";
import type { HealthItem } from "./api";

const item = (code: string, severity: HealthItem["severity"]): HealthItem => ({ code, severity, title: code, text: code, since: "2026-11-30T00:00:00Z", cause: "x" });

test("info is good to know, everything else needs attention", () => {
  const items = [item("a", "info"), item("b", "warning"), item("c", "error"), item("d", "critical")];
  expect(needsAttention(items).map((i) => i.code)).toEqual(["b", "c", "d"]);
  expect(goodToKnow(items).map((i) => i.code)).toEqual(["a"]);
});
