import { DataClass } from "@maipai/spec/gen/ts/data-class.js";

// The Stack's data classes, declared once (DATA-LOCATION-STACK, part 1). A
// class is a folder whose contents share one owner, one size and access
// profile, one durability need and one rule for what happens when it is
// missing. The shape is the spec's (`data-class.schema.json`); the list is
// the Stack's, because commons never holds a product's layout. Every
// consumer draws from this array: lib/paths.ts resolves each class's folder
// from it, and the installer, the Storage page, the mover, describeFolder and
// the backup read it too.
//
// Every `default` equals the layout the Stack had before locations existed,
// so adopting an existing install moves no file. Home owns engine data that
// lives with Home; everything below lives under the Stack's own data folder.
//
// The `degrades` entries are feature codes (the design record gives the
// features in prose; the codes are named here, once).
//
// This file imports nothing from lib/paths.ts: paths.ts imports this.

const GB = 1_000_000_000;

export const DATA_CLASSES: DataClass[] = [
  {
    id: "stack-state",
    title: "Stack state",
    help: "The Stack's database, its keys and its settings, plus every job result the Stack writes into its own data folder. Nothing else can replace this, so put it on a disk you trust and back up.",
    level: "basic",
    default: { base: "root", subpath: "" },
    holds: "stack.db, -wal and -shm; keys/; admin-setup-code; declared-folders.json; feature-pins.json; gen-history.json; isolation-paused.json; licence-acceptances.json; lora-source-keys.json; service-wall.json; coding/; media/; jobs/; images/; video/; music/; score/; segments/; speech-recorded/; splash/; loras/; voice-datasets/; voice-training/; youtube/ (live recordings and HEVC segments)",
    size: "MB to a few GB",
    access: "small random writes, fsync on every commit; bursts of writes while a job runs",
    durability: "irreplaceable",
    rebuild: "none",
    sensitive: "keys",
    needs: ["sqlite", "private"],
    whenMissing: "hold",
    degrades: [],
    move: "offline",
    refetch: false,
    backup: "hot",
  },
  {
    id: "stack-models",
    title: "AI models",
    help: "The model files the Stack downloads and the store index beside them. They are large and slow to fetch again, so give them a fast disk with room to grow.",
    level: "basic",
    default: { base: "root", subpath: "models" },
    holds: "the pinned model tree and the store folder together (manifests, pins and staged downloads)",
    size: "4 GB to over 100 GB",
    access: "written once by a download, read at load",
    durability: "rebuildable",
    rebuild: "download",
    sensitive: "none",
    needs: ["large-files"],
    whenMissing: "degrade",
    degrades: ["chat", "image", "video", "music"],
    move: "online",
    refetch: true,
    backup: "exclude",
    largestFileBytes: 24 * GB,
  },
  {
    id: "stack-engines",
    title: "AI engines",
    help: "The programs that run the models, their build contexts and the caches their workers keep. Lost engines are fetched again, so this suits a big disk.",
    level: "advanced",
    default: { base: "root", subpath: "engines" },
    holds: "installed engine binaries and their ready markers; generators/ (ComfyUI and friends); sandbox-images/ (sandbox and browser build contexts); home/ (worker HOME caches)",
    size: "hundreds of MB to a few GB",
    access: "written once by a download or a build, executed often",
    durability: "rebuildable",
    rebuild: "download",
    sensitive: "none",
    needs: ["exec"],
    whenMissing: "degrade",
    degrades: ["chat", "coding", "browser", "sandbox"],
    move: "online",
    refetch: true,
    backup: "exclude",
  },
  {
    id: "stack-logs",
    title: "Logs and scratch",
    help: "The Stack's own record of what it did, its resource history and the scratch space jobs work in. All of it starts empty without costing anything.",
    level: "expert",
    default: { base: "root", subpath: "logs" },
    holds: "the hub's structured logs, rotated; resource-history/ and resource-history-events.ndjson; tmp/ (per-job working directories); voice-previews/; calltimes/",
    size: "up to the rotation cap, plus whatever a running job leaves behind",
    access: "appends and short-lived scratch writes",
    durability: "disposable",
    rebuild: "empty",
    sensitive: "none",
    needs: [],
    whenMissing: "degrade",
    degrades: [],
    move: "empty",
    refetch: false,
    backup: "exclude",
  },
].map((c) => DataClass.parse({ product: "stack", ...c }));

// Every name the Stack creates directly under its data folder, mapped to the
// class that owns it. Found by walking backend/src for the join calls that
// hang a name off the data directory, plus the constants those calls pass
// through. The store folder and the model tree belong to stack-models
// together, because the store index and the model tree are downloaded as one
// set.
export const TOP_LEVEL_OWNERS: Record<string, string> = {
  // stack-state: the database, the secrets key, the settings files and the
  // folders holding the Stack's own results.
  "stack.db": "stack-state",
  "service-wall.json": "stack-state",
  "keys": "stack-state",
  "admin-setup-code": "stack-state",
  "declared-folders.json": "stack-state",
  "feature-pins.json": "stack-state",
  "gen-history.json": "stack-state",
  "isolation-paused.json": "stack-state",
  "licence-acceptances.json": "stack-state",
  "lora-source-keys.json": "stack-state",
  "coding": "stack-state",
  "media": "stack-state",
  "jobs": "stack-state",
  "images": "stack-state",
  "video": "stack-state",
  "music": "stack-state",
  "score": "stack-state",
  "segments": "stack-state",
  "speech-recorded": "stack-state",
  "splash": "stack-state",
  "loras": "stack-state",
  "voice-datasets": "stack-state",
  "voice-training": "stack-state",
  "youtube": "stack-state",
  // stack-models: the model tree and the store folder beside it.
  "models": "stack-models",
  "store": "stack-models",
  // stack-engines: the engine installs, the generator programs, the container
  // build contexts and the worker caches.
  "engines": "stack-engines",
  "generators": "stack-engines",
  "sandbox-images": "stack-engines",
  "home": "stack-engines",
  // stack-logs: the log stream, the resource history and the scratch space.
  "logs": "stack-logs",
  "resource-history": "stack-logs",
  "resource-history-events.ndjson": "stack-logs",
  "tmp": "stack-logs",
  "voice-previews": "stack-logs",
  "calltimes": "stack-logs",
};

export function dataClassById(id: string): DataClass {
  const found = DATA_CLASSES.find((c) => c.id === id);
  if (!found) throw new Error(`No data class named "${id}" (see lib/dataClasses.ts)`);
  return found;
}
