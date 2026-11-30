import { describe, expect, test } from "bun:test";
import { OffsetFilter } from "@/lib/captureClock";

describe("OffsetFilter", () => {
  test("maps a source time onto this clock using the smallest delay seen, so batching or a slow read does not move it", () => {
    const filter = new OffsetFilter(10_000);
    filter.observe(1000, 11_080); // the guest's clock is 10 000 ms behind; this one took 80 ms to arrive
    filter.observe(2000, 12_020); // the quickest: 20 ms
    filter.observe(3000, 13_150);
    expect(filter.map(5000)).toBe(15_020);
  });
  test("nothing observed yet maps a time to itself", () => {
    expect(new OffsetFilter().map(1234)).toBe(1234);
  });
  test("old samples expire so a clock that drifts is followed", () => {
    const filter = new OffsetFilter(5000);
    filter.observe(0, 100);
    filter.observe(10_000, 10_300);
    expect(filter.map(20_000)).toBe(20_300);
  });
  test("sound counted in packets: four packets read at once get four distinct, evenly spaced times ending at the read", () => {
    const filter = new OffsetFilter();
    const stamps: number[] = [];
    // the capture read arrives at t=1000 carrying packets 0..3 (20 ms each); the last one is the newest
    for (let i = 0; i < 4; i += 1) filter.observe(i * 20, 1000);
    for (let i = 0; i < 4; i += 1) stamps.push(filter.map(i * 20));
    expect(stamps).toEqual([1000 - 60, 1000 - 40, 1000 - 20, 1000]);
  });
});
