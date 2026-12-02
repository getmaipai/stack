import { describe, expect, test } from "bun:test";
import { pinRefusal, type PinPlanInput } from "@/lib/featurePinPlan";

const GB = 1_073_741_824;
const PEAKS: Record<string, number> = { "chat:max": 90 * GB, "coding:max": 90 * GB, "pictures:boost": 20 * GB, "video:boost": 30 * GB, "video:max": 60 * GB, "music:boost": 8 * GB };
const base = (over: Partial<PinPlanInput>): PinPlanInput => ({
  feature: "video", level: "boost", others: [], name: (f) => ({ chat: "Chat", coding: "Coding", pictures: "Pictures", video: "Video", music: "Music" })[f] ?? f,
  peakBytes: (f, l) => PEAKS[`${f}:${l}`] ?? null, fitsEver: (f, l) => (PEAKS[`${f}:${l}`] ?? Infinity) <= 100 * GB,
  holders: ["chat", "coding"], roomBesideHolder: () => 25 * GB, ...over,
});

describe("pin safety", () => {
  test("Standard and Reduced always fit, even beside a Max holder", () => {
    for (const level of ["standard", "reduced"]) expect(pinRefusal(base({ level, others: [{ feature: "coding", level: "max" }] }))).toBeNull();
  });
  test("a level with no model on this computer is refused with what to do", () => {
    expect(pinRefusal(base({ feature: "music", level: "max" }))).toBe("Music has no max model on this computer, so it cannot be pinned to Max. Pin it to Standard.");
  });
  test("a level this computer can never hold is refused", () => {
    expect(pinRefusal(base({ level: "max", fitsEver: () => false }))).toBe("Video at Max needs about 60 GB, and this computer can never hold it. Pin it to a lower level.");
  });
  test("a Max holder leaves room for a smaller pin and refuses a bigger one", () => {
    const withHolder = [{ feature: "coding", level: "max" }];
    expect(pinRefusal(base({ feature: "music", level: "boost", others: withHolder }))).toBeNull();
    expect(pinRefusal(base({ feature: "video", level: "boost", others: withHolder }))).toBe("Coding is pinned to Max and leaves about 25 GB, but Video at Boost needs about 30 GB. Release Coding first, or pin Video lower.");
  });
  test("pinning a Max holder refuses when another pin could not run beside it", () => {
    expect(pinRefusal(base({ feature: "chat", level: "max", others: [{ feature: "video", level: "boost" }] }))).toBe("Video is pinned to Boost and needs about 30 GB, but Max for Chat leaves about 25 GB. Release Video first, or pin it lower.");
    expect(pinRefusal(base({ feature: "chat", level: "max", others: [{ feature: "music", level: "boost" }] }))).toBeNull();
  });
  test("two machine holders cannot both be pinned to Max", () => {
    expect(pinRefusal(base({ feature: "chat", level: "max", others: [{ feature: "coding", level: "max" }] }))).toBe("Coding is pinned to Max and holds the machine, so Chat cannot also be pinned to Max. Release Coding first.");
  });
  test("two job features may both be pinned to Max: the queue runs their jobs one after another", () => {
    expect(pinRefusal(base({ feature: "video", level: "max", others: [{ feature: "pictures", level: "max" }] }))).toBeNull();
  });
});
