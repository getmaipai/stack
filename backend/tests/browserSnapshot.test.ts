// BROWSER-03b: the pure snapshot builder. Feeds hand-built accessibility trees
// (the shape puppeteer's page.accessibility.snapshot() returns) and checks the
// printed lines, refs and cut behaviour.
import { expect, test } from "bun:test";
import { buildSnapshot, type AxNode } from "@/lib/browserSnapshot";

test("prints roles with refs for interactive nodes and flattens noise roles", () => {
  const tree: AxNode = {
    role: "WebArea",
    name: "Home",
    children: [
      {
        role: "generic",
        children: [
          { role: "heading", name: "Dashboard", level: 1, backendNodeId: 2 },
          { role: "button", name: "Save", backendNodeId: 3 },
          { role: "none", children: [{ role: "link", name: "Docs", url: "https://example.com/docs", backendNodeId: 4 }] },
          { role: "presentation", children: [{ role: "InlineTextBox", name: "|", children: [{ role: "textbox", name: "Search", backendNodeId: 5 }] }] },
        ],
      },
    ],
  }
  const { text, refs, truncated } = buildSnapshot(tree)
  expect(truncated).toBe(false)
  expect(text.split("\n")).toEqual([
    '- WebArea "Home"',
    '  - heading "Dashboard" [level=1]',
    '  - button "Save" [ref=e3]',
    '  - link "Docs" [url=https://example.com/docs] [ref=e4]',
    '  - textbox "Search" [ref=e5]',
  ])
  expect([...refs.entries()]).toEqual([["e3", 3], ["e4", 4], ["e5", 5]])
})

test("StaticText prints as text only when non-empty and not equal to the parent name", () => {
  const tree: AxNode = {
    role: "WebArea",
    name: "Home",
    children: [
      { role: "StaticText", name: "  ", backendNodeId: 10 },
      { role: "button", name: "Save", children: [{ role: "StaticText", name: "Save", backendNodeId: 11 }] },
      { role: "paragraph", name: "", children: [{ role: "StaticText", name: "A note about  billing ", backendNodeId: 12 }] },
    ],
  }
  const { text } = buildSnapshot(tree)
  expect(text.split("\n")).toEqual([
    '- WebArea "Home"',
    '  - button "Save"',
    '  - paragraph ""',
    '    - text "A note about billing"',
  ])
})

test("names are collapsed, cut to maxNameChars with dots, and quotes are escaped", () => {
  const tree: AxNode = {
    role: "WebArea",
    name: 'He said "hi"   there',
    children: [{ role: "button", name: "abcdefghij", backendNodeId: 20 }],
  }
  const cut = buildSnapshot(tree, { maxNameChars: 6 })
  expect(cut.text.split("\n")).toEqual(['- WebArea "He sai..."', '  - button "abcdef..." [ref=e20]'])
  const escaped = buildSnapshot(tree)
  expect(escaped.text.split("\n")).toEqual(['- WebArea "He said \\"hi\\" there"', '  - button "abcdefghij" [ref=e20]'])
})

test("nodes deeper than maxDepth become one cut line per cut parent", () => {
  const tree: AxNode = {
    role: "WebArea",
    name: "Home",
    children: [
      { role: "list", children: [{ role: "listitem", children: [{ role: "button", name: "Deep", backendNodeId: 30 }] }] },
      { role: "group", children: [{ role: "list", children: [{ role: "listitem", children: [{ role: "button", name: "Also deep", backendNodeId: 31 }] }] }] },
    ],
  }
  const { text } = buildSnapshot(tree, { maxDepth: 2 })
  expect(text.split("\n")).toEqual([
    '- WebArea "Home"',
    '  - list ""',
    '    - listitem ""',
    '      - ... (deeper content cut)',
    '  - group ""',
    '    - list ""',
    '      - ... (deeper content cut)',
  ])
})

test("maxChars stops adding lines, sets truncated, and appends the cut notice", () => {
  const tree: AxNode = {
    role: "WebArea",
    name: "Home",
    children: [
      { role: "button", name: "Alpha", backendNodeId: 40 },
      { role: "button", name: "Bravo", backendNodeId: 41 },
      { role: "button", name: "Charlie", backendNodeId: 42 },
    ],
  }
  const { text, refs, truncated } = buildSnapshot(tree, { maxChars: 80 })
  expect(truncated).toBe(true)
  const lines = text.split("\n")
  expect(lines.slice(0, 3)).toEqual(['- WebArea "Home"', '  - button "Alpha" [ref=e40]', '  - button "Bravo" [ref=e41]'])
  expect(lines[lines.length - 1]).toBe("- ... (snapshot cut at 80 characters; ask for a subtree with a ref)")
  expect(refs.has("e42")).toBe(false)
})

test("subtree prints only that node with depth restarting at 0", () => {
  const tree: AxNode = {
    role: "WebArea",
    name: "Home",
    children: [
      { role: "button", name: "Outside", backendNodeId: 50 },
      { role: "group", backendNodeId: 51, children: [{ role: "button", name: "Inside", backendNodeId: 52 }] },
    ],
  }
  const { text, refs } = buildSnapshot(tree, { subtree: "e51" })
  expect(text.split("\n")).toEqual(['- group ""', '  - button "Inside" [ref=e52]'])
  expect(refs.has("e50")).toBe(false)
  expect(refs.get("e52")).toBe(52)
})

test("a stale subtree ref throws with the recovery message", () => {
  const tree: AxNode = { role: "WebArea", name: "Home", children: [{ role: "button", name: "Save", backendNodeId: 60 }] }
  expect(() => buildSnapshot(tree, { subtree: "e999" })).toThrow("That ref is not on the page any more. Take a new snapshot and use a ref from it.")
})

test("refs are stable across two calls on the same tree", () => {
  const tree: AxNode = {
    role: "WebArea",
    name: "Home",
    children: [{ role: "checkbox", name: "Agree", checked: true, backendNodeId: 70, disabled: true }],
  }
  const first = buildSnapshot(tree)
  const second = buildSnapshot(tree)
  expect(first.text).toBe(second.text)
  expect([...second.refs.entries()]).toEqual([["e70", 70]])
  expect(first.text).toContain(' [checked] [disabled] [ref=e70]')
})
