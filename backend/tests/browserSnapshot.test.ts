// BROWSER-03b / BROWSER-24: the snapshot trimmer. Input is Playwright's AI snapshot text; checks refs, the character cut and one ref's subtree.
import { expect, test } from "bun:test";
import { buildSnapshot } from "@/lib/browserSnapshot";

const tree = [
  '- generic [active] [ref=e1]:',
  '  - heading "Dashboard" [level=1] [ref=e2]',
  '  - button "Save" [ref=e3]',
  '  - list [ref=e4]:',
  '    - link "Docs" [ref=e5]:',
  '      - /url: https://example.com/docs',
  '    - link "More" [ref=e6]',
  '  - iframe [ref=e7]:',
  '    - textbox "inner" [ref=f1e2]',
].join("\n");

test("keeps the tree and lists every ref, frame refs included", () => {
  const { text, refs, truncated } = buildSnapshot(tree);
  expect(truncated).toBe(false);
  expect(text).toBe(tree);
  expect([...refs]).toEqual(["e1", "e2", "e3", "e4", "e5", "e6", "e7", "f1e2"]);
});

test("maxChars cuts at a line, sets truncated, appends the notice, and refs are only those shown", () => {
  const { text, refs, truncated } = buildSnapshot(tree, { maxChars: 80 });
  expect(truncated).toBe(true);
  expect(text.split("\n").at(-1)).toContain("snapshot cut at 80 characters");
  expect(refs.has("f1e2")).toBe(false);
  expect(refs.has("e1")).toBe(true);
});

test("a subtree prints that node and its children, dedented", () => {
  const { text, refs } = buildSnapshot(tree, { subtree: "e4" });
  expect(text.split("\n")).toEqual(['- list [ref=e4]:', '  - link "Docs" [ref=e5]:', '    - /url: https://example.com/docs', '  - link "More" [ref=e6]']);
  expect([...refs]).toEqual(["e4", "e5", "e6"]);
});

test("a stale subtree ref throws with the recovery message", () => {
  expect(() => buildSnapshot(tree, { subtree: "e99" })).toThrow("Take a new snapshot");
});
