import { expect, test } from "bun:test";
import { buildPinCheck } from "@/lib/featurePinCheck";

const GB = 1_073_741_824;
const check = buildPinCheck({
  levelPeak: (f, l) => (({ "pictures:boost": 20 * GB, "video:boost": 30 * GB, "video:max": 80 * GB }) as Record<string, number>)[`${f}:${l}`] ?? null,
  fitsEver: (_f, _l, peak) => peak <= 70 * GB,
  swap: () => ({ planBytes: 90 * GB, budgetBytes: 117 * GB, fits: true }),
});

test("the real numbers reach the check: Boost fits, an oversize Max does not, and a Max swap leaves budget minus plan", () => {
  expect(check("pictures", "boost", [])).toBeNull();
  expect(check("video", "max", [])).toBe("Video at Max needs about 80 GB, and this computer can never hold it. Pin it to a lower level.");
  expect(check("music", "boost", [])).toBe("Music has no boost model on this computer, so it cannot be pinned to Boost. Pin it to Standard.");
  expect(check("video", "boost", [{ feature: "coding", level: "max" }])).toBe("Coding is pinned to Max and leaves about 27 GB, but Video at Boost needs about 30 GB. Release Coding first, or pin Video lower.");
  expect(check("pictures", "boost", [{ feature: "coding", level: "max" }])).toBeNull();
  expect(check("chat", "max", [{ feature: "video", level: "boost" }])).toBe("Video is pinned to Boost and needs about 30 GB, but Max for Chat leaves about 27 GB. Release Video first, or pin it lower.");
  expect(check("chat", "reduced", [{ feature: "coding", level: "max" }])).toBeNull();
});

test("a swap that cannot run is refused as too big", () => {
  const noFit = buildPinCheck({ levelPeak: () => null, fitsEver: () => true, swap: () => ({ planBytes: 130 * GB, budgetBytes: 117 * GB, fits: false }) });
  expect(noFit("coding", "max", [])).toBe("Coding at Max needs about 130 GB, and this computer can never hold it. Pin it to a lower level.");
});
