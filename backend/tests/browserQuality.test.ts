// BROWSER-15: the picture's JPEG quality follows the bytes a second it costs, so a playing video is smooth over a slow link
// (Home drops frames when a viewer falls behind, which looks like choppy motion) and a still page stays sharp.
import { describe, expect, test } from "bun:test";
import { QUALITY_STEPS, QualityGovernor } from "@/lib/screencastQuality";

describe("QualityGovernor", () => {
  test("starts at the sharpest step and steps down one level a second while the picture is heavy", () => {
    const g = new QualityGovernor();
    expect(g.quality).toBe(QUALITY_STEPS[0]!);
    expect(g.sample(5_000_000)).toBe(QUALITY_STEPS[1]!);
    expect(g.sample(5_000_000)).toBe(QUALITY_STEPS[2]!);
  });
  test("never goes below the lowest step", () => {
    const g = new QualityGovernor();
    for (let i = 0; i < 20; i += 1) g.sample(9_000_000);
    expect(g.quality).toBe(QUALITY_STEPS.at(-1)!);
  });
  test("a light picture climbs back one level at a time, and the band between holds still", () => {
    const g = new QualityGovernor();
    g.sample(5_000_000); g.sample(5_000_000);
    expect(g.sample(1_800_000)).toBeNull(); // between the two limits: no change
    expect(g.sample(200_000)).toBe(QUALITY_STEPS[1]!);
    expect(g.sample(200_000)).toBe(QUALITY_STEPS[0]!);
    expect(g.sample(200_000)).toBeNull(); // already the sharpest
  });
});
