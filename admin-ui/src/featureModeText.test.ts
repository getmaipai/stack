import { describe, expect, test } from "bun:test";
import { featureLine, featureName, levelName } from "./featureModeText";
import type { FeatureModeRecord } from "./featureModeText";

const base: FeatureModeRecord = { feature: "chat", modes: ["normal", "max"], mode: "normal", target: "normal", state: "stable", held_by: "none", since: 0, grace_ms: 180000, releases_at: null, pinned: false, pin: null, level: "standard", levels: ["standard", "max"], enforced: true, enforced_note: null, reason: null, max_available: true, max_unavailable_reason: null };

describe("feature level words", () => {
  test("plain names", () => { expect(featureName("pictures")).toBe("Pictures"); expect(featureName("video")).toBe("Video"); expect(featureName("other")).toBe("other"); expect(levelName("boost")).toBe("Boost"); });
  test("automatic Standard", () => {
    expect(featureLine(base, 0)).toBe("Automatic. Standard unless something needs more.");
    expect(featureLine({ ...base, levels: ["standard"] }, 0)).toBe("Standard only. This feature has no other level to pin yet.");
  });
  test("a pin says its level, who set it, and that it stays", () => {
    const pinned = { ...base, level: "reduced" as const, pinned: true, pin: { level: "reduced" as const, set_by: "operator", since: 0 }, enforced: false, enforced_note: "Saved. Nothing applies the reduced level to chat yet, so it runs as it did before." };
    expect(featureLine(pinned, 0)).toBe("Pinned to Reduced by the operator. It stays until you release it. Saved. Nothing applies the reduced level to chat yet, so it runs as it did before.");
  });
  test("an automatic Max shows when it ends", () => {
    expect(featureLine({ ...base, mode: "max", target: "max", level: "max", held_by: "person_1", releases_at: 180000 }, 0)).toBe("Automatic Max, held by a person on this home. Returns to Standard in about 3 min if unused.");
    expect(featureLine({ ...base, mode: "max", target: "max", level: "max" }, 0)).toContain("timer waits");
  });
  test("a switch in progress and a failure", () => {
    expect(featureLine({ ...base, state: "switching", target: "max" }, 0)).toContain("Switching to Max");
    expect(featureLine({ ...base, state: "failed", reason: "Not enough memory." }, 0)).toBe("Not enough memory.");
  });
});
