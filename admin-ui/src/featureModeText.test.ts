import { describe, expect, test } from "bun:test";
import { featureLine, featureName } from "./featureModeText";
import type { FeatureModeRecord } from "./featureModeText";

const base: FeatureModeRecord = { feature: "chat", modes: ["normal", "max"], mode: "normal", target: "normal", state: "stable", held_by: "none", since: 0, grace_ms: 180000, releases_at: null, pinned: false, reason: null, max_available: true, max_unavailable_reason: null };

describe("feature mode words", () => {
  test("plain names", () => { expect(featureName("picture")).toBe("Pictures"); expect(featureName("other")).toBe("other"); });
  test("normal with and without a Max switch", () => {
    expect(featureLine(base, 0)).toBe("Normal. Max is available.");
    expect(featureLine({ ...base, max_available: false, max_unavailable_reason: "No Max switch is built for this feature yet." }, 0)).toBe("No Max switch is built for this feature yet.");
  });
  test("max shows who holds it and when it ends", () => {
    expect(featureLine({ ...base, mode: "max", target: "max", held_by: "operator", releases_at: 180000 }, 0)).toBe("Max, held by the operator. Returns to Normal in about 3 min if unused.");
    expect(featureLine({ ...base, mode: "max", target: "max", pinned: true }, 0)).toContain("kept up");
    expect(featureLine({ ...base, mode: "max", target: "max" }, 0)).toContain("timer waits");
  });
  test("a switch in progress and a failure", () => {
    expect(featureLine({ ...base, state: "switching", target: "max" }, 0)).toContain("Switching to Max");
    expect(featureLine({ ...base, state: "failed", reason: "Not enough memory." }, 0)).toBe("Not enough memory.");
  });
});
