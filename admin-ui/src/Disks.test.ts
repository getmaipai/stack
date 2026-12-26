import { expect, test } from "bun:test";
import { driveListNotice, partText, partTitle } from "./Disks";

test("an unreadable slice says size unknown, never zero", () => {
  expect(partText({ kind: "app_backups", label: "Home backups", bytes: null, status: "not_readable" })).toBe("Home backups: size unknown, not readable");
});
test("a slice still being measured says so", () => {
  expect(partText({ kind: "app_data", label: "Home data", bytes: null, status: "measuring" })).toBe("Home data: measuring");
});
test("a partial slice shows its number plainly, rounded down, with the caveat only in the tooltip", () => {
  const p = { kind: "app_data", label: "MaiPai Home data", bytes: 128_656_486_400, status: "partial" };
  expect(partText(p)).toBe("MaiPai Home data 119 GB");
  expect(partTitle(p)).toBe("partial: some subfolders could not be read");
  expect(partText({ kind: "app_backups", label: "MaiPai Home backups", bytes: 498_900_992, status: "partial" })).toBe("MaiPai Home backups 475 MB");
});
test("a measured slice rounds as usual and has no caveat", () => {
  const p = { kind: "app_data", label: "MaiPai Home data", bytes: 128_656_486_400, status: "measured" };
  expect(partText(p)).toBe("MaiPai Home data 120 GB");
  expect(partTitle(p)).toBeUndefined();
});
test("an unreadable slice with no number keeps its words and explains itself in the tooltip", () => {
  expect(partTitle({ kind: "app_backups", label: "x", bytes: null, status: "not_readable" })).toBe("The Stack's user cannot read this folder.");
});
test("a drive list that never loads says so and what to do, instead of loading forever", () => {
  expect(driveListNotice(null, true)).toBe("The drive list is not available: the Stack did not answer. Reload the page, or sign in again if your session ended.");
  expect(driveListNotice(null, false)).toBeNull();
  expect(driveListNotice([], true)).toBeNull();
});
