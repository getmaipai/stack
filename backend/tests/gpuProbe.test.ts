import { expect, test } from "bun:test";
import { cardBudget, classifyBus, parseCards, solverDevices } from "@/lib/gpuProbe";

// Output measured on the MSI laptop (RTX 2070 Super Max-Q inside, RTX 3070 in a Razer Core X), 2026-11-30.
const CSV = `0, NVIDIA GeForce RTX 2070 Super with Max-Q Design, 00000000:01:00.0, 8192, 5, 406, Disabled
1, NVIDIA GeForce RTX 3070, 00000000:0B:00.0, 8192, 1, 350, Disabled`;

test("the card behind a removable bridge is external, the other internal", () => {
  const cards = parseCards(CSV, (bus) => ({ realPath: bus, removable: bus.includes(":0B:") ? ["unknown", "removable"] : ["unknown"] }));
  expect(cards.map((c) => [c.index, c.kind, c.volatile])).toEqual([[0, "internal", false], [1, "external", true]]);
  expect(cards[1]).toMatchObject({ bus: "thunderbolt", totalBytes: 8192 * 1_048_576, reservedBytes: 350 * 1_048_576 });
});

test("with no kernel facts a card is internal and the bus unknown", () => {
  expect(classifyBus(null)).toEqual({ kind: "internal", bus: "unknown" });
});

test("a display card holds back half a gigabyte more", () => {
  const base = { totalBytes: 8 * 1_073_741_824, reservedBytes: 406 * 1_048_576 };
  expect(cardBudget({ ...base, displayActive: true })).toBe(cardBudget({ ...base, displayActive: false }) - 0.5 * 1_073_741_824);
});

test("solver devices list each card then system memory", () => {
  const cards = parseCards(CSV, () => null);
  const devices = solverDevices({ totalRamGb: 32, isAppleSilicon: false, unifiedMemoryGb: 0, cudaDevices: [] } as never, cards);
  expect(devices.map((d) => d.id)).toEqual(["00000000:01:00.0", "00000000:0b:00.0", "cpu"]);
});
