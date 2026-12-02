// Entry point for `stack-modes`. Reads the Stack's view token from the
// environment or its key file, then hands the arguments to runModesCli.
// The token itself is never printed.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runModesCli } from "../backend/src/lib/modesCli";

const dataDir = process.env.MAIPAI_STACK_DATA_DIR ?? "/usr/local/maipai-home/stack/data";
const base = process.env.STACK_URL ?? "http://127.0.0.1:8770";

function readToken(): string | null {
  const fromEnv = process.env.STACK_HOME_VIEW_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    const stored = readFileSync(join(dataDir, "keys", "home-view-token"), "utf8").trim();
    return stored.length > 0 ? stored : null;
  } catch {
    return null;
  }
}

const code = await runModesCli(process.argv.slice(2), {
  fetch,
  token: readToken,
  base,
  now: () => Date.now(),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});
process.exit(code);
