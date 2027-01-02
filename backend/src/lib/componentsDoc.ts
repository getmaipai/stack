// docs/components.md, drawn from the code so it can never drift: one
// section per role, the engine pins per platform, and a row per profile
// with the pinned model and its facts. `collectComponentsCatalog` reads
// the real modules; `renderComponentsDoc` is pure so a test can feed it
// a scripted catalog. Written by scripts/gen-components-doc.ts and
// drift-checked by scripts/check.sh like docs/api/openapi.json.
import { POCKET_TTS_UNGATED_REPO } from "@/speech/pocketTts";
import { POCKET_TTS_CLONING_REVISION, POCKET_TTS_CLONING_WEIGHTS, POCKET_TTS_PRESET_VOICES, POCKET_TTS_VOICES_REVISION } from "@/speech/voices";
import { BGUTIL_POT_PINS, FFMPEG_PINS, FPCALC_PINS, MEDIA_COMPONENTS, NODE_RUNTIME_PINS } from "@/media/pins";
import { BUNDLED_RUNTIMES, ENGINE_BINARIES, engineRole, MANAGED_RUNTIMES, type BundledRuntime, type EngineBinaryPin, type ManagedRuntime } from "@/lib/engineCatalog";
import packageJson from "../../package.json";
import { BROWSER_LIBRARY } from "@/lib/browserEngine";
import { ROLE_CANDIDATES, SPLASH_LOCAL_CHAT_MODELS, STACK_HELPER_MODEL_ID, STACK_MODELS, type RoleCandidate } from "@/lib/modelCatalog";
import type { CatalogModelLike } from "@/lib/modelStore";
import { PROFILE_MODEL_BINDINGS, PROFILE_TIERS, type ProfileTier } from "@/profiles";
import { ROLE_IDS, ROLES, type RoleId, HEAVY_ROLE, PICTURE_READER_ROLE, PRIMARY_ROLE } from "@/roles";
import { PROFILE_IDS } from "@/lib/profileIds";

export interface ComponentsCatalog {
  roles: RoleId[];
  labels: Record<string, string>;
  engines: EngineBinaryPin[];
  profiles: ProfileTier[];
  models: CatalogModelLike[];
  candidates: Partial<Record<string, RoleCandidate[]>>;
  runtimes: Array<BundledRuntime & { version: string }>;
  managed: ManagedRuntime[];
  shares?: Partial<Record<string, string>>;
  /** The model a tier binds a role to (profiles.ts): the row shows it
   * over the largest pin, since that is what the Stack starts. */
  bindings?: Partial<Record<string, Partial<Record<string, string>>>>;
}

/** The chat model a profile starts when a Splash-run model is offered to it (Qwen4 on p128, owner decision 2026-12-06) instead of the llama-server pin profiles.ts binds. */
function withSplashChat(bindings: Record<string, Partial<Record<string, string>>>): Record<string, Partial<Record<string, string>>> {
  const merged = Object.fromEntries(Object.entries(bindings).map(([id, roles]) => [id, { ...roles }]));
  for (const entry of SPLASH_LOCAL_CHAT_MODELS) for (const profile of entry.profiles) merged[profile] = { ...merged[profile], chat: entry.pin.id };
  return merged;
}

export function collectComponentsCatalog(): ComponentsCatalog {
  const shares = Object.fromEntries(ROLE_IDS.flatMap((role) => { const definition = ROLES[role] as { sharesModelWith?: string }; return definition.sharesModelWith ? [[role, definition.sharesModelWith]] : []; }));
  const dependencies = (packageJson as { dependencies?: Record<string, string> }).dependencies ?? {};
  const runtimes = BUNDLED_RUNTIMES.map((runtime) => ({ ...runtime, version: dependencies[runtime.name] ?? "not in package.json" }));
  return { roles: [...ROLE_IDS], labels: Object.fromEntries(ROLE_IDS.map((role) => [role, ROLES[role].label])), engines: ENGINE_BINARIES, profiles: PROFILE_TIERS, models: STACK_MODELS, candidates: ROLE_CANDIDATES, runtimes, managed: MANAGED_RUNTIMES, shares, bindings: withSplashChat(PROFILE_MODEL_BINDINGS) };
}

const PROFILE_ORDER = PROFILE_IDS;
const LLAMA_ROLES = new Set<string>([PRIMARY_ROLE, HEAVY_ROLE, "judge", "router", PICTURE_READER_ROLE, "embed"]);

function gb(bytes: number | undefined): string { return !bytes ? "unknown" : bytes < 104_857_600 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${(bytes / 1_073_741_824).toFixed(2)} GB`; }
function stance(profile: ProfileTier, role: RoleId): string {
  if (profile.resident.includes(role)) return "resident";
  if (profile.onDemand.includes(role)) return "on demand";
  if (profile.installedOnly.includes(role)) return "installed only";
  return "not available";
}
// A pin's minimum profile; a pin that names none or names one that is
// not a tier is treated as needing the largest tier, so a typo can
// never make a model appear to fit every machine.
function minimumProfileIndex(model: CatalogModelLike): number {
  const named = typeof model.sizing === "object" && model.sizing !== null && "profile" in model.sizing ? String((model.sizing as { profile: unknown }).profile) : "";
  const index = PROFILE_ORDER.indexOf(named);
  return index < 0 ? PROFILE_ORDER.length - 1 : index;
}
function fits(model: CatalogModelLike, profile: ProfileTier): boolean {
  return PROFILE_ORDER.indexOf(profile.id) >= minimumProfileIndex(model);
}
/** The largest pin that fits: the highest minimum profile, then the
 * biggest file, never the array's order. */
function largest(models: CatalogModelLike[]): CatalogModelLike | undefined {
  return [...models].sort((a, b) => minimumProfileIndex(b) - minimumProfileIndex(a) || (b.download?.approx_bytes ?? 0) - (a.download?.approx_bytes ?? 0))[0];
}
function quantization(model: CatalogModelLike): string {
  const sizing = model.sizing as { quantization?: unknown } | undefined;
  return typeof sizing?.quantization === "string" ? sizing.quantization : "unknown";
}

/** The model a tier starts for a role, with the role's stance there. One
 * rule for the profile matrix and the per-role tables. */
function pick(catalog: ComponentsCatalog, profile: ProfileTier, role: RoleId): { stance: string; model?: CatalogModelLike; lane?: boolean } {
  const roleStance = stance(profile, role);
  if (roleStance === "not available") return { stance: roleStance };
  const modelRole = catalog.shares?.[role] ?? role;
  const ownRolePins = catalog.models.filter((candidate) => candidate.role === role && candidate.download?.sha256 && !candidate.component);
  // The judge shares chat's model on p16, where it has no pin that fits.
  const rowRole = role === "judge" && profile.id === "p16" ? PRIMARY_ROLE : ownRolePins.length > 0 ? role : modelRole;
  const rowPins = catalog.models.filter((candidate) => candidate.role === rowRole && candidate.download?.sha256 && !candidate.component);
  const fitting = rowPins.filter((candidate) => fits(candidate, profile));
  const bound = catalog.bindings?.[profile.id]?.[rowRole];
  const model = fitting.find((candidate) => candidate.id === bound) ?? largest(fitting);
  if (role === HEAVY_ROLE && ownRolePins.length === 0) {
    // Coding has no model of its own: when the chat model serves coding it is one more lane on the chat process.
    const chat = pick(catalog, profile, PRIMARY_ROLE).model;
    return { stance: roleStance, model: chat?.launch?.servesCoding ? chat : undefined, lane: Boolean(chat?.launch?.servesCoding) };
  }
  return { stance: roleStance, model };
}

const STANCE_WORDS: Record<string, string> = { resident: "always on", "on demand": "on demand", "installed only": "installed only" };

export function renderComponentsDoc(catalog: ComponentsCatalog): string {
  const lines: string[] = [];
  const row = (...cells: string[]) => lines.push(`| ${cells.join(" | ")} |`);
  lines.push("---", "type: reference", "audience: developer", "generated: true", "---", "");
  lines.push("<!-- GENERATED by backend/scripts/gen-components-doc.ts from roles.ts, engineCatalog.ts, profiles.ts and modelCatalog.ts. Do not edit; run `bun run gen:components-doc` in backend/. -->");
  lines.push("# What the Stack supports");
  lines.push("");
  lines.push("Every feature, engine and model this build of the Stack ships, and what each kind of computer runs. Find your computer's profile first, then read down its column to see what the Stack starts for each feature. Every model and engine is pinned by exact revision and checksum, and this page is generated from the code, so it cannot drift from what the Stack installs.");
  lines.push("");
  lines.push("## Profiles");
  lines.push("");
  lines.push("The Stack sizes your computer by memory: unified memory on Apple silicon, video memory (VRAM) on an NVIDIA card. It picks the largest profile your memory clears.");
  lines.push("");
  row("Profile", "Memory", "What it can run"); row("---", "---", "---");
  for (const profile of catalog.profiles) row(`**${profile.id}**`, `${profile.minUnifiedGb} GB or more of unified memory, or ${profile.minVramGb} GB or more of VRAM`, profile.label);
  lines.push("");
  lines.push("## What each profile runs");
  lines.push("");
  lines.push("For each feature (role): the model the Stack starts on that profile, and how. **Always on** means loaded and ready. **On demand** means loaded by the first request and unloaded when idle; heavy jobs (pictures, video, music) wait their turn. A dash means the profile cannot run it.");
  lines.push("");
  const matrixRoles = catalog.roles.filter((role) => role !== "helper");
  row("Feature", ...catalog.profiles.map((profile) => profile.id)); row("---", ...catalog.profiles.map(() => "---"));
  for (const role of matrixRoles) {
    row(`**${catalog.labels[role] ?? role}** (\`${role}\`)`, ...catalog.profiles.map((profile) => {
      const chosen = pick(catalog, profile, role);
      if (chosen.stance === "not available") return "-";
      const words = STANCE_WORDS[chosen.stance] ?? chosen.stance;
      return chosen.model ? `\`${chosen.model.id}\`, ${words}${chosen.lane ? " (a lane on the chat process)" : ""}` : words;
    }));
  }
  lines.push("");
  lines.push("The model shown is what the Stack starts by default. Other pinned models for the same feature are listed under the feature below and can be chosen from the admin page.");
  lines.push("");
  lines.push("## Engines");
  lines.push("");
  lines.push("An engine is the program that runs a model. The Stack picks one per feature and checks after each start that the right model answered. You can change the chat or coding engine with `stack.engines.chat.engine` or `stack.engines.coding.engine`.");
  lines.push("");
  row("Engine", "Runs", "Where", "When the Stack uses it"); row("---", "---", "---", "---");
  row("llama-server (llama.cpp)", "chat, coding, judge, router, embeddings, vision", "macOS on Apple silicon; Linux and Windows with an NVIDIA card", "The default on every profile. Also the fallback whenever another engine cannot start.");
  row("Splash", "chat and coding with Qwen4", "macOS 26.4 or later on an M3 chip or newer, 36 GB or more", "Runs the Qwen4 chat model that p128 computers start, with coding as a second lane on the same process.");
  row("mlx-serve", "chat", "macOS on Apple silicon", "Only when chosen. It is the second chat engine.");
  row("oMLX", "chat", "macOS 15 or later on Apple silicon", "Only when chosen, never automatically. It generated faster than llama-server but made more tool-call mistakes in tests (15 of 70 tool names wrong against 65 of 70 right), so llama-server stayed the default.");
  lines.push("");
  lines.push("Every pinned engine build:");
  lines.push("");
  row("Engine build", "Version", "Platform", "Status"); row("---", "---", "---", "---");
  for (const pin of catalog.engines.filter((candidate) => engineRole(candidate.name) === PRIMARY_ROLE || engineRole(candidate.name) === HEAVY_ROLE)) row(`\`${pin.id}\``, pin.tag, `${pin.platform} ${pin.arch}${pin.requiresNvidia ? " (NVIDIA)" : ""}`, pin.verified ? "pinned, verified" : "pinned, not yet verified");
  for (const runtime of catalog.managed.filter((candidate) => candidate.roles.includes(PRIMARY_ROLE))) row(`\`${runtime.name}\``, runtime.version, runtime.platforms, "environment the Stack builds from a hashed requirements file; updates with the Stack");
  lines.push("");
  lines.push("## Features in detail");
  lines.push("");
  lines.push("One section per feature: how it runs, then the model per profile with its size, licence and source.");
  lines.push("");
  for (const role of catalog.roles) {
    lines.push(`### ${catalog.labels[role] ?? role} (\`${role}\`)`);
    lines.push("");
    const shares = catalog.shares?.[role];
    if (shares) { lines.push(`Shares \`${shares}\`'s model and process unless bound elsewhere; the rows below are \`${shares}\`'s pins seen from this feature.`); lines.push(""); }
    if (role === "helper") { lines.push(`The admin page's chat assistant (HELPER-01). Not part of any machine profile: it runs the judge's pinned model \`${STACK_HELPER_MODEL_ID}\` (Qwen3-4B Q4_K_M, Apache-2.0) in a process of its own on llama-server, loaded by the first admin message and unloaded after \`stack.engines.helper.keep_warm_minutes\` idle (default 5). It is never on \`/v1\`. The bench that chose the model is \`docs/helper-bench.md\`; the model row is under judge.`); lines.push(""); continue; }
    if (role === HEAVY_ROLE) { lines.push("Coding has no model or process of its own. Where the chat model serves coding (Qwen4 on p128), a coding request is one more lane on the chat process, so coding never loads a second engine or model. The `stack.engines.coding.engine` setting still picks llama-server or Splash for a profile whose chat model does not serve coding. Owner decision, December 2026."); lines.push(""); }
    const modelRole = shares ?? role;
    if (LLAMA_ROLES.has(role)) {
      lines.push(SPLASH_LOCAL_CHAT_MODELS.length > 0 && (role === PRIMARY_ROLE || role === HEAVY_ROLE || role === "router") ? "Engine: llama-server by default (see Engines above). The Qwen4 chat model that p128 computers start runs on Splash." : "Engine: llama-server by default (see Engines above).");
      lines.push("");
    } else {
      // A tool pin (uv) serves the role its name maps to.
      const pins = catalog.engines.filter((pin) => engineRole(pin.name) === role);
      const managed = catalog.managed.filter((candidate) => candidate.roles.includes(modelRole));
      const runtimes = catalog.runtimes.filter((runtime) => runtime.roles.includes(modelRole));
      const engineCandidates = (catalog.candidates[modelRole] ?? []).filter((candidate) => candidate.kind === "engine");
      lines.push("Engines:");
      lines.push("");
      row("Engine", "Version", "Platform", "Status"); row("---", "---", "---", "---");
      for (const pin of pins) row(`\`${pin.id}\``, pin.tag, `${pin.platform} ${pin.arch}${pin.requiresNvidia ? " (NVIDIA)" : ""}`, `${pin.verified ? "pinned, verified" : "pinned, not yet verified"}${pin.name === "splash" ? " (the coding engine on Apple silicon with an M3 chip or newer, 36 GB or more and macOS 26.4 or later; llama-server is the fallback)" : pin.tool === "uv" ? ` (the tool that builds the ${role} environment)` : catalog.managed.some((runtime) => runtime.name === pin.name) ? " (the engine's source; its environment is the row below)" : ""}`);
      for (const runtime of managed) row(`\`${runtime.name}\``, runtime.version, runtime.platforms, "an environment the Stack assembles through the pinned uv from a hashed requirements file; updates with the Stack's release");
      for (const runtime of runtimes) row(`\`${runtime.name}\``, runtime.version, runtime.platforms, "bundled with the Stack; updates with the Stack's release, never the engine index");
      for (const candidate of engineCandidates) row(candidate.name, "", "", `candidate (${candidate.source})`);
      if (pins.length === 0 && runtimes.length === 0 && engineCandidates.length === 0 && managed.length === 0) row("not yet", "", "", "");
      lines.push("");
    }
    row("Profile", "Stance", "Model", "Quantization", "Size", "Measured memory", "Licence", "Source"); row("---", "---", "---", "---", "---", "---", "---", "---");
    const pinned = catalog.models.filter((model) => model.role === modelRole && model.download?.sha256 && !model.component);
    const components = catalog.models.filter((model) => model.role === modelRole && model.download?.sha256 && model.component);
    const modelCandidates = (catalog.candidates[modelRole] ?? []).filter((candidate) => candidate.kind === "model");
    const shown = new Set<string>();
    for (const profile of catalog.profiles) {
      const chosen = pick(catalog, profile, role);
      if (chosen.stance === "not available") { row(profile.id, "not available", "", "", "", "", "", ""); continue; }
      const model = chosen.model;
      if (model) shown.add(model.id);
      const measured = model?.measured;
      const missing = modelCandidates.length > 0 ? `candidate (${modelCandidates.map((candidate) => candidate.name).join(", ")})` : "not yet";
      row(profile.id, STANCE_WORDS[chosen.stance] ?? chosen.stance, model ? `\`${model.id}\`${chosen.lane ? " (the chat model)" : ""}` : missing, model ? quantization(model) : "", model ? gb(model.download?.approx_bytes) : "", measured ? `${gb(measured.footprintBytes)} (${measured.hardware})` : model ? "not measured" : "", model?.license ?? "", model ? `${model.repo ?? "catalog"} @ ${(model.revision ?? "unknown").slice(0, 8)}` : "");
    }
    const alsoPinned = pinned.filter((model) => !shown.has(model.id));
    if (alsoPinned.length && shown.size > 0) {
      lines.push("");
      lines.push(`Also pinned, started only when chosen (Home's "load this model"): ${alsoPinned.map((model) => `\`${model.id}\` (${quantization(model)}, ${gb(model.download?.approx_bytes)}, ${model.license ?? "licence unknown"}, ${model.repo ?? "catalog"} @ ${model.revision ?? "unknown"}${model.role === HEAVY_ROLE ? ", optional p128 coding choice; not selected by default" : model.imageInput ? ", reads pictures" : ""})`).join("; ")}.`);
    }
    if (components.length) {
      lines.push("");
      lines.push(`Installed beside the model, never selected on its own: ${components.map((component) => `\`${component.id}\` (${component.component}, ${gb(component.download?.approx_bytes)}, ${component.license ?? "licence unknown"}, ${component.repo ?? "catalog"} @ ${component.revision ?? "unknown"}${component.id === "image-tool-yolox-s" && !component.measured ? "; resident footprint unmeasured" : ""})`).join("; ")}.`);
    }
    if (modelRole === "tts") {
      // What the Stack fetches for the voice engine on an explicit need,
      // never on its start (STACK-94d): the preset voices by name, the
      // gated cloning weights with a token and cloning turned on.
      const presets = Object.keys(POCKET_TTS_PRESET_VOICES);
      lines.push("");
      lines.push(`Fetched by the Stack only when a request needs them (the engine runs offline): ${presets.length} preset voices (\`${presets.slice(0, 4).join("`, `")}\`, and the rest of the engine's English catalog), each a precomputed embedding at \`${POCKET_TTS_UNGATED_REPO}\` revision \`${POCKET_TTS_VOICES_REVISION.slice(0, 8)}\` pinned by sha256; a community voice as an \`hf://\` path, pinned to its commit and the hub's digest, with the licence its repository or folder states; and \`${POCKET_TTS_CLONING_WEIGHTS.id}\` (cloning-weights, ${gb(POCKET_TTS_CLONING_WEIGHTS.download?.approx_bytes)}, ${POCKET_TTS_CLONING_WEIGHTS.license}, \`${POCKET_TTS_CLONING_WEIGHTS.repo}\` @ \`${POCKET_TTS_CLONING_REVISION.slice(0, 8)}\`, sha256 \`${POCKET_TTS_CLONING_WEIGHTS.download?.sha256.slice(0, 8)}…\`), once, with the person's token, when \`stack.engines.tts.voice_cloning\` is on.`);
    }
    lines.push("");
  }
  lines.push("## Other tools");
  lines.push("");
  // The hosted browser is not a model role either: the one library the Stack installs for it is listed with its pin and licence (BROWSER-25).
  lines.push("### Hosted browser (`browser`)");
  lines.push("");
  lines.push("A library the Stack installs and compiles into its binary; no browser is downloaded with it (Chromium comes in the browser machine's image). `check-browser-engine` on the installed binary proves it loads.");
  lines.push("");
  row("Library", "Version", "Licence", "Used for"); row("---", "---", "---", "---");
  row(`\`${BROWSER_LIBRARY.name}\``, (packageJson as { dependencies?: Record<string, string> }).dependencies?.[BROWSER_LIBRARY.name] ?? "not in package.json", BROWSER_LIBRARY.licence, BROWSER_LIBRARY.use);
  lines.push("");
  // The media service is not a model role: its tools are listed once, with the licence the pin records (MEDIA-STACK-01).
  lines.push("### Media service (`media`)");
  lines.push("");
  lines.push("Tools the media jobs run (probe, fetch, transcode, preview), fetched on the first job that needs them, each pinned by checksum. ffmpeg and ffprobe are one verified archive per platform; fpcalc is one Chromaprint archive per platform; the YouTube token provider is a bare binary per platform; yt-dlp and shazam-signature are hashed PyPI requirements files in uv environments.");
  lines.push("");
  row("Tool", "Build", "Licence", "Source", "Why"); row("---", "---", "---", "---", "---");
  for (const component of MEDIA_COMPONENTS) row(`\`${component.name}\``, component.version, component.licence, component.source, component.why);
  lines.push("");
  row("ffmpeg and ffprobe archive", "Platform", "Status"); row("---", "---", "---");
  for (const pin of FFMPEG_PINS) row(`\`${pin.id}\``, `${pin.platform} ${pin.arch}`, pin.verified ? "pinned, verified" : "pinned, not yet verified");
  lines.push("");
  row("fpcalc (Chromaprint) archive", "Platform", "Status"); row("---", "---", "---");
  for (const pin of FPCALC_PINS) row(`\`${pin.id}\``, `${pin.platform} ${pin.arch}`, pin.verified ? "pinned, verified" : "pinned, not yet verified");
  lines.push("");
  row("YouTube token provider", "Platform", "Status"); row("---", "---", "---");
  lines.push("");
  row("YouTube token provider", "Platform", "Status"); row("---", "---", "---");
  for (const pin of BGUTIL_POT_PINS) row(`\`${pin.id}\``, `${pin.platform} ${pin.arch}`, pin.verified ? "pinned, verified" : "pinned, not yet verified");
  lines.push("");
  row("Pinned JavaScript runtime", "Platform", "Status"); row("---", "---", "---");
  for (const pin of NODE_RUNTIME_PINS) row(`\`${pin.id}\``, `${pin.platform} ${pin.arch}`, pin.verified ? "pinned, verified" : "pinned, not yet verified");
  lines.push("");
  row("Hashed requirements file", "Package", "Platform", "Status"); row("---", "---", "---", "---");
  for (const platform of ["darwin arm64", "darwin x64", "linux arm64", "linux x64"]) row("`backend/src/media/shazamio-core.requirements.txt`", "shazamio-core==2.0.0", platform, "pinned, wheel hashes required");
  lines.push("");
  lines.push("Media titles, credits and captions use libass ASS scripts with Didot, Bodoni 72 or Baskerville display type, Gill Sans, Futura or Helvetica Neue small caps, and Baskerville, Hoefler Text or Didot names. When these font families cannot be resolved, the Stack falls back to its Arial drawtext rendering.");
  lines.push("");
  return lines.join("\n");
}
