// BROWSER-03b: turn an accessibility tree into the compact text snapshot the
// model reads (same shape as Playwright MCP's snapshot). Pure function: the
// input is plain data (what page.accessibility.snapshot() returns), no
// puppeteer import. Interactive nodes get a stable ref like e12 derived from
// the backendNodeId so a later action can point at the same node.

export type AxNode = {
  role?: string
  name?: string
  value?: string | number
  level?: number
  checked?: boolean | "mixed"
  disabled?: boolean
  focused?: boolean
  url?: string
  backendNodeId?: number
  children?: AxNode[]
}

export interface SnapshotOptions {
  maxChars?: number
  maxDepth?: number
  maxNameChars?: number
  /** A ref like "e12"; only that node's subtree is printed, depth restarts at 0. */
  subtree?: string
}

export interface SnapshotResult {
  text: string
  refs: Map<string, number>
  truncated: boolean
}

/** Roles that act, so they get a ref the model can point at. */
const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "menuitem",
  "tab",
  "option",
  "switch",
  "slider",
  "spinbutton",
  "listbox",
])

/** Roles that carry no signal; their children print at the same depth. */
const NOISE_ROLES = new Set(["none", "presentation", "generic", "InlineTextBox", "LineBreak", ""])

const MAX_URL_CHARS = 200

function normalizeName(raw: string, maxNameChars: number): string {
  const collapsed = raw.replace(/\s+/g, " ").trim()
  const cut = collapsed.length > maxNameChars ? `${collapsed.slice(0, maxNameChars)}...` : collapsed
  return cut.replace(/"/g, '\\"')
}

function indentFor(depth: number): string {
  return "  ".repeat(depth)
}

export function buildSnapshot(root: AxNode, opts?: SnapshotOptions): SnapshotResult {
  const maxChars = opts?.maxChars ?? 12000
  const maxDepth = opts?.maxDepth ?? 12
  const maxNameChars = opts?.maxNameChars ?? 120

  let startNode = root
  if (opts?.subtree !== undefined) {
    const found = findByRef(root, opts.subtree)
    if (found === null) {
      throw new Error("That ref is not on the page any more. Take a new snapshot and use a ref from it.")
    }
    startNode = found
  }

  const refs = new Map<string, number>()
  const lines: string[] = []
  let used = 0
  let truncated = false

  // Returns false when the budget is spent and walking can stop.
  function push(line: string): boolean {
    if (truncated) return false
    const cost = lines.length === 0 ? line.length : line.length + 1
    if (used + cost > maxChars) {
      truncated = true
      return false
    }
    lines.push(line)
    used += cost
    return true
  }

  function visit(node: AxNode, depth: number, parentName: string | undefined): boolean {
    const role = node.role ?? ""
    const noise = NOISE_ROLES.has(role)
    const isStaticText = role === "StaticText"
    const parentCollapsed = parentName === undefined ? undefined : parentName.replace(/\s+/g, " ").trim()
    const ownCollapsed = node.name === undefined ? undefined : node.name.replace(/\s+/g, " ").trim()

    let printed = false
    if (!noise) {
      const skipStaticText = isStaticText && ((ownCollapsed === undefined || ownCollapsed === "") || ownCollapsed === parentCollapsed)
      if (!skipStaticText) {
        const shownRole = isStaticText ? "text" : role
        const name = normalizeName(node.name ?? "", maxNameChars)
        let line = `${indentFor(depth)}- ${shownRole} "${name}"`
        if (role === "link" && node.url !== undefined) {
          line += ` [url=${node.url.slice(0, MAX_URL_CHARS)}]`
        }
        if (node.level !== undefined) line += ` [level=${node.level}]`
        if (node.checked === true) line += " [checked]"
        if (node.checked === "mixed") line += " [checked=mixed]"
        if (node.disabled === true) line += " [disabled]"
        if (node.focused === true) line += " [focused]"
        if (node.value !== undefined) line += ` [value="${normalizeName(String(node.value), maxNameChars)}"]`
        let ref: string | undefined
        if (INTERACTIVE_ROLES.has(role) && node.backendNodeId !== undefined) {
          ref = `e${node.backendNodeId}`
          line += ` [ref=${ref}]`
        }
        printed = true
        if (!push(line)) return false
        if (ref !== undefined) refs.set(ref, node.backendNodeId!)
      }
    }

    // Children print one level deeper; a skipped (noise or deduped) node
    // flattens, so its children stay at this depth. One cut line per parent
    // whose children fall past maxDepth.
    const childDepth = printed ? depth + 1 : depth
    const children = node.children ?? []
    let cutChildren = false
    for (const child of children) {
      if (childDepth > maxDepth) {
        cutChildren = true
        continue
      }
      if (!visit(child, childDepth, node.name)) return false
    }
    if (cutChildren) {
      if (!push(`${indentFor(childDepth)}- ... (deeper content cut)`)) return false
    }
    return true
  }

  visit(startNode, 0, undefined)
  if (truncated) {
    lines.push(`- ... (snapshot cut at ${maxChars} characters; ask for a subtree with a ref)`)
  }
  return { text: lines.join("\n"), refs, truncated }
}

function findByRef(node: AxNode, ref: string): AxNode | null {
  if (node.backendNodeId !== undefined && `e${node.backendNodeId}` === ref) return node
  for (const child of node.children ?? []) {
    const found = findByRef(child, ref)
    if (found !== null) return found
  }
  return null
}
