// BROWSER-03b, rebuilt on Playwright (BROWSER-25): the model reads Playwright's AI snapshot, a text tree with refs on every node it can act
// on (e12, or f1e3 inside an iframe). This file only trims it: one ref's subtree, and a character budget cut at a line. Pure functions over text.

export interface SnapshotOptions {
  maxChars?: number
  /** A ref like "e12"; only that node's subtree is printed, indentation restarts at 0. */
  subtree?: string
}

export interface SnapshotResult {
  text: string
  refs: Set<string>
  truncated: boolean
}

const REF = /\[ref=([A-Za-z0-9]+)\]/g
const indentOf = (line: string): number => line.length - line.trimStart().length

export function refsIn(text: string): Set<string> {
  const refs = new Set<string>()
  for (const match of text.matchAll(REF)) refs.add(match[1]!)
  return refs
}

export function buildSnapshot(tree: string, opts?: SnapshotOptions): SnapshotResult {
  const maxChars = opts?.maxChars ?? 12000
  let lines = tree.split("\n").filter((line) => line.trim() !== "")
  if (opts?.subtree !== undefined) {
    const marker = `[ref=${opts.subtree}]`
    const at = lines.findIndex((line) => line.includes(marker))
    if (at < 0) throw new Error("That ref is not on the page any more. Take a new snapshot and use a ref from it.")
    const base = indentOf(lines[at]!)
    let end = at + 1
    while (end < lines.length && indentOf(lines[end]!) > base) end += 1
    lines = lines.slice(at, end).map((line) => line.slice(base))
  }
  const kept: string[] = []
  let used = 0
  let truncated = false
  for (const line of lines) {
    const cost = kept.length === 0 ? line.length : line.length + 1
    if (used + cost > maxChars) { truncated = true; break }
    kept.push(line)
    used += cost
  }
  if (truncated) kept.push(`- ... (snapshot cut at ${maxChars} characters; ask for a subtree with a ref)`)
  const text = kept.join("\n")
  return { text, refs: refsIn(text), truncated }
}
