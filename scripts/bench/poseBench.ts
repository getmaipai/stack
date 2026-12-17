// PERCEPT-04: which body keypoint finder reads posture best, and do body landmarks or the vision model tell similar actions apart?
// Run:    MAIPAI_STACK_KEY=... bun run bench:pose -- --run <folder>     Verify: bun run bench:pose -- --verify
// The folder holds posture/<standing|sitting|lying|fall>/* and actions/<first>-vs-<second>/<first or second>/* (pictures or short videos).
// Only counts are saved. Pictures stay where they are.
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bodyKeypoints, postureOf, type Keypoints } from "../../backend/src/pose/poseKeypoints";

export const RESULT_PATH = join(import.meta.dir, "../../docs/pose-bench.json");
const CANDIDATES = ["apple", "movenet", "vitpose"] as const;
const POSTURES = { standing: "upright", sitting: "upright", lying: "lying", fall: "lying" } as const;
const FRAMES_NEEDED = 10;
const PAIRS_NEEDED = 10;

type Score = { frames: number; right: number };
export interface PairScore { pair: string; clips: number; landmarks: number; vision: number }
export interface PoseBench { posture: Record<string, Record<string, Score>>; actions: PairScore[]; kept: string; actionMethod: "landmarks" | "vision" }

const accuracy = (scores: Record<string, Score>) => Object.values(scores).reduce((sum, s) => sum + s.right, 0) / Math.max(1, Object.values(scores).reduce((sum, s) => sum + s.frames, 0));

export function summarize(posture: PoseBench["posture"], actions: PairScore[]): PoseBench {
  const kept = Object.keys(posture).sort((a, b) => accuracy(posture[b]!) - accuracy(posture[a]!))[0] ?? "";
  const total = (key: "landmarks" | "vision") => actions.reduce((sum, row) => sum + row[key], 0);
  return { posture, actions, kept, actionMethod: total("landmarks") >= total("vision") ? "landmarks" : "vision" };
}

export function problems(result: PoseBench | null): string[] {
  if (!result?.posture) return ["no result yet"];
  const found: string[] = [];
  for (const name of CANDIDATES) for (const posture of Object.keys(POSTURES)) {
    const frames = result.posture[name]?.[posture]?.frames ?? 0;
    if (frames < FRAMES_NEEDED) found.push(`${name} ${posture}: ${frames} frames, needs ${FRAMES_NEEDED}`);
  }
  if (result.actions.length < PAIRS_NEEDED) found.push(`${result.actions.length} action pairs, needs ${PAIRS_NEEDED}`);
  const right = summarize(result.posture, result.actions);
  if (result.kept !== right.kept || result.actionMethod !== right.actionMethod) found.push("the choice does not match the scores");
  return found;
}

/** A person's joints measured from their own middle and size, so where they stand does not matter. */
export function shape(points: Keypoints): Record<string, [number, number]> {
  const all = Object.entries(points).filter(([, j]) => j && j.confidence >= 0.3) as Array<[string, { x: number; y: number }]>;
  const mid = (axis: "x" | "y") => all.reduce((sum, [, j]) => sum + j[axis], 0) / Math.max(1, all.length);
  const [cx, cy] = [mid("x"), mid("y")];
  const size = Math.max(1e-6, ...all.map(([, j]) => Math.hypot(j.x - cx, j.y - cy)));
  return Object.fromEntries(all.map(([name, j]) => [name, [(j.x - cx) / size, (j.y - cy) / size]]));
}

export function nearestAction(wanted: ReturnType<typeof shape>, others: Array<{ action: string; shape: ReturnType<typeof shape> }>): string | null {
  let best: string | null = null;
  let closest = Infinity;
  for (const other of others) {
    const shared = Object.keys(wanted).filter((name) => other.shape[name]);
    if (shared.length === 0) continue;
    const distance = shared.reduce((sum, name) => sum + Math.hypot(wanted[name]![0] - other.shape[name]![0], wanted[name]![1] - other.shape[name]![1]), 0) / shared.length;
    if (distance < closest) [closest, best] = [distance, other.action];
  }
  return best;
}

/** The pictures in a folder; a video gives one picture a second. */
function pictures(folder: string, work: string): string[] {
  return readdirSync(folder).sort().flatMap((name, i) => {
    const path = join(folder, name);
    // Every input is written again as a plain JPEG: a camera or website file may carry bytes the finder refuses.
    if (!/\.(jpe?g|png|mp4|mov|webm)$/i.test(name)) return [];
    const stem = join(work, `${folder.replace(/\W+/g, "_")}-${i}`);
    const rate = /\.(mp4|mov|webm)$/i.test(name) ? ["-vf", "fps=1"] : ["-frames:v", "1"];    // fps drops a lone picture
    const done = Bun.spawnSync(["ffmpeg", "-v", "error", "-i", path, ...rate, `${stem}-%03d.jpg`]);
    if (done.exitCode !== 0) throw new Error(`Could not read ${name}. Use a JPEG picture or an MP4 clip.`);
    return readdirSync(work).filter((file) => join(work, file).startsWith(`${stem}-`)).map((file) => join(work, file));
  });
}

async function apple(path: string): Promise<{ keypoints: Keypoints; posture: string }> {
  const found = await bodyKeypoints(readFileSync(path));
  return found.people[0] ?? { keypoints: {}, posture: "unknown" };
}

function other(model: "movenet" | "vitpose", paths: string[]): string[] {
  if (paths.length === 0) return [];
  const done = Bun.spawnSync(["uv", "run", join(import.meta.dir, "pose_model.py"), model, ...paths], { stderr: "inherit" });
  if (done.exitCode !== 0) throw new Error(`The ${model} runner failed. Check the weights folder named in scripts/bench/pose_model.py.`);
  return done.stdout.toString().trim().split("\n").map((line) => {
    const row = JSON.parse(line) as { width: number; height: number; keypoints: Keypoints };
    return postureOf(row.keypoints, row.width, row.height);
  });
}

async function askVision(paths: string[], actions: string[]): Promise<string> {
  const base = process.env.MAIPAI_STACK_URL ?? "http://127.0.0.1:8770";
  const images = paths.slice(0, 4).map((path) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${readFileSync(path).toString("base64")}` } }));
  const response = await fetch(new URL("/v1/chat/completions", base), {
    method: "POST", signal: AbortSignal.timeout(180_000),
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.MAIPAI_STACK_KEY ?? ""}` },
    body: JSON.stringify({ model: "chat", temperature: 0, max_tokens: 20, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: "user", content: [{ type: "text", text: `Is the person ${actions[0]} or ${actions[1]}? Answer with one of those two words.` }, ...images] }] }),
  });
  if (!response.ok) throw new Error(`The Stack answered ${response.status}. Set MAIPAI_STACK_URL and MAIPAI_STACK_KEY.`);
  const reply = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const said = (reply.choices?.[0]?.message?.content ?? "").toLowerCase();
  return actions.find((action) => said.includes(action.toLowerCase())) ?? "";
}

async function run(folder: string): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), "pose-bench-"));
  try {
    const posture: PoseBench["posture"] = { apple: {}, movenet: {}, vitpose: {} };
    for (const [name, want] of Object.entries(POSTURES)) {
      const paths = pictures(join(folder, "posture", name), work);
      const read: Record<string, string[]> = { apple: [], movenet: other("movenet", paths), vitpose: other("vitpose", paths) };
      for (const path of paths) read.apple!.push((await apple(path)).posture);
      for (const candidate of CANDIDATES) posture[candidate]![name] = { frames: paths.length, right: read[candidate]!.filter((got) => got === want).length };
    }
    const actions: PairScore[] = [];
    for (const pair of readdirSync(join(folder, "actions")).filter((name) => name.includes("-vs-"))) {
      const names = pair.split("-vs-");
      const clips: Array<{ action: string; shape: ReturnType<typeof shape>; paths: string[] }> = [];
      for (const action of names) for (const file of readdirSync(join(folder, "actions", pair, action)).sort()) {
        const one = mkdtempSync(join(work, "clip-"));
        Bun.spawnSync(["cp", join(folder, "actions", pair, action, file), one]);
        const paths = pictures(one, work);
        clips.push({ action, shape: shape((await apple(paths[Math.floor(paths.length / 2)]!)).keypoints), paths });
      }
      let landmarks = 0;
      let vision = 0;
      for (const clip of clips) {
        if (nearestAction(clip.shape, clips.filter((c) => c !== clip)) === clip.action) landmarks += 1;
        if ((await askVision(clip.paths, names)) === clip.action) vision += 1;
      }
      actions.push({ pair, clips: clips.length, landmarks, vision });
    }
    writeFileSync(RESULT_PATH, `${JSON.stringify(summarize(posture, actions), null, 2)}\n`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  if (args[0] === "--run" && args[1]) await run(args[1]);
  else if (args[0] !== "--verify") { console.error("Use --run <folder> or --verify."); process.exit(2); }
  const result = existsSync(RESULT_PATH) ? (JSON.parse(readFileSync(RESULT_PATH, "utf8")) as PoseBench) : null;
  const found = problems(result);
  console.log(found.length ? `pose bench: ${found.slice(0, 4).join("; ")}` : `pose bench: keep ${result!.kept}; actions by ${result!.actionMethod}`);
  process.exit(found.length ? 1 : 0);
}
