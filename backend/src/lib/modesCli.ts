// The command line for feature modes: `stack-modes list | set | release`.
// Talks to the running Stack over its loopback HTTP API and prints one line
// per feature. All the answers the operator sees are built here, in plain
// sentences; the Stack only answers with data or a refusal sentence.

export interface ModesCliDeps {
  fetch: typeof fetch;
  /** The Stack's view token, or null when the key file cannot be read. */
  token: () => string | null;
  /** Base URL of the Stack, no trailing slash. */
  base: string;
  /** Clock in epoch milliseconds, for the time-to-release column. */
  now: () => number;
  out: (line: string) => void;
  err: (line: string) => void;
}

interface ModeRow {
  feature?: string;
  mode?: string;
  level?: string;
  levels?: string[];
  held_by?: string;
  state?: string;
  releases_at?: number | null;
  pinned?: boolean;
  reason?: string | null;
  max_available?: boolean;
}

const USAGE = [
  "Usage:",
  "  stack-modes list",
  "  stack-modes set <feature> <reduced|standard|boost|max> [--pin] [--idle-minutes N]",
  "  stack-modes release <feature>",
];

const MODES = ["reduced", "standard", "boost", "max", "normal"];

/** One HTTP round trip. Gives back the parsed body, or prints the trouble and says it failed. */
async function call(
  deps: ModesCliDeps,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ ok: true; body: any } | { ok: false }> {
  const token = deps.token();
  if (token === null) {
    deps.err(
      "The Stack's key file was not found (keys/home-view-token in its data folder). Run this on the computer that runs the Stack.",
    );
    return { ok: false };
  }
  const headers: Record<string, string> = { "x-maipai-home-token": token };
  let payload: string | undefined;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await deps.fetch(`${deps.base}${path}`, { method, headers, body: payload });
  } catch {
    deps.err(`The Stack did not answer at ${deps.base}. Check that it is running, then try again.`);
    return { ok: false };
  }
  let parsed: any = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const error = parsed && typeof parsed.error === "string" ? parsed.error : null;
    deps.err(error ?? `The Stack answered ${res.status}.`);
    return { ok: false };
  }
  return { ok: true, body: parsed };
}

function describe(row: ModeRow, now: number): string {
  const feature = row.feature ?? "?";
  const mode = row.level ?? row.mode ?? "?";
  let line = `${feature.padEnd(10)}${mode.padEnd(9)}${row.held_by ?? "none"}`;
  if (row.pinned) line += " pinned until released";
  else if (typeof row.releases_at === "number") line += ` automatic, ends in ${Math.max(0, Math.ceil((row.releases_at - now) / 60_000))} min`;
  else line += " automatic";
  if (row.state === "failed" && row.reason) line += ` ${row.reason}`;
  if (row.max_available === false && (row.levels ?? ["max"]).includes("max")) line += " no Max switch yet";
  if (row.levels && row.levels.length === 1) line += " standard only";
  return line;
}

/** Parses the options after `set <feature> <mode>`. Returns null on bad input. */
function parseSetFlags(rest: string[]): { pin: boolean; idleMinutes: number | null } | null {
  let pin = false;
  let idleMinutes: number | null = null;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--pin") {
      pin = true;
    } else if (flag === "--idle-minutes") {
      const value = Number(rest[++i]);
      if (!Number.isFinite(value)) return null;
      idleMinutes = value;
    } else {
      return null;
    }
  }
  return { pin, idleMinutes };
}

export async function runModesCli(argv: string[], deps: ModesCliDeps): Promise<number> {
  const [command, ...args] = argv;

  if (command === "list") {
    if (args.length > 0) {
      USAGE.forEach((line) => deps.err(line));
      return 2;
    }
    const res = await call(deps, "GET", "/stack/v1/modes");
    if (!res.ok) return 1;
    const rows: ModeRow[] = Array.isArray(res.body?.modes) ? res.body.modes : [];
    for (const row of rows) deps.out(describe(row, deps.now()));
    return 0;
  }

  if (command === "set") {
    const [feature, mode, ...rest] = args;
    const flags = parseSetFlags(rest);
    if (!feature || !mode || !MODES.includes(mode) || flags === null) {
      USAGE.forEach((line) => deps.err(line));
      return 2;
    }
    const payload: Record<string, unknown> = { level: mode === "normal" ? "standard" : mode, held_by: "operator" };
    if (flags.pin) payload.pinned = true;
    if (flags.idleMinutes !== null) payload.grace_ms = flags.idleMinutes * 60_000;
    const res = await call(deps, "PUT", `/stack/v1/modes/${feature}`, payload);
    if (!res.ok) return 1;
    deps.out(`${feature} is now ${mode}.`);
    return 0;
  }

  if (command === "release") {
    const [feature, ...rest] = args;
    if (!feature || rest.length > 0) {
      USAGE.forEach((line) => deps.err(line));
      return 2;
    }
    const res = await call(deps, "DELETE", `/stack/v1/modes/${feature}`);
    if (!res.ok) return 1;
    deps.out(`${feature} is back to normal.`);
    return 0;
  }

  USAGE.forEach((line) => deps.err(line));
  return 2;
}
