import { expect, test } from "bun:test";
import { partText } from "./Disks";

test("an unreadable slice says size unknown, never zero", () => {
  expect(partText({ kind: "app_backups", label: "Home backups", bytes: null, status: "not_readable" })).toBe("Home backups: size unknown, not readable");
});
test("a slice still being measured says so", () => {
  expect(partText({ kind: "app_data", label: "Home data", bytes: null, status: "measuring" })).toBe("Home data: measuring");
});
test("a partial slice is a lower bound", () => {
  expect(partText({ kind: "app_data", label: "Home data", bytes: 2_000_000_000, status: "partial" })).toContain("at least");
});
test("a lower bound never rounds up: 119.8 GB counted reads as at least 119 GB", () => {
  expect(partText({ kind: "app_data", label: "Household records", bytes: 128_656_486_400, status: "partial" })).toBe("Household records at least 119 GB");
  expect(partText({ kind: "app_data", label: "Household records", bytes: 128_656_486_400, status: "measured" })).toBe("Household records 120 GB");
});
