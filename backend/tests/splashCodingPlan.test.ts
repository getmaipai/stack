import { expect, test } from "bun:test";
import { splashCodingMemoryPlan } from "@/lib/splash";

test("coding on Splash is capped and admitted with 15% headroom over its estimate, in whole GiB, one definition for the cap and the ledger (SPLASH-MEM-02)", () => {
  const estimate = 74_393_563_995;
  const plan = splashCodingMemoryPlan({ estimateBytes: estimate, measuredBytes: null });
  expect(plan.capBytes % 1_073_741_824).toBe(0);
  expect(plan.capBytes).toBeGreaterThanOrEqual(Math.ceil(estimate * 1.15));
  expect(plan.capBytes).toBeLessThan(estimate * 1.15 + 1_073_741_824);
  expect(plan.ledgerHeadroomBytes).toBe(plan.capBytes - estimate);
  // The hub's coding process measured 83.5 GB half an hour after load; the cap sits above it.
  expect(plan.capBytes).toBeGreaterThan(83_500_000_000);
  // A measured footprint above the estimate wins.
  expect(splashCodingMemoryPlan({ estimateBytes: 10e9, measuredBytes: 20e9 }).capBytes).toBeGreaterThanOrEqual(23e9);
});
