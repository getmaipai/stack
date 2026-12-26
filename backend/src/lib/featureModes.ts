// Per-feature records. Each feature sits at a level (reduced, standard, boost or max)
// and a pin holds a level until someone releases it. Without a pin a feature
// is automatic: Standard, or Max until its idle timer ends it. A Max
// switch is an external swap (the coding-mode swap today); features without
// one cannot go to Max. The clock and the switches are injected so tests and
// callers control time and hardware.

export const FEATURES = ["chat", "coding", "pictures", "video", "image", "music"] as const;
export type Feature = (typeof FEATURES)[number];
export type FeatureMode = "normal" | "max";
export const LEVELS = ["reduced", "standard", "boost", "max"] as const;
export type Level = (typeof LEVELS)[number];
/** The feature ids are the model-choice category ids (`GET /stack/v1/choices`): chat, coding, pictures, video, music (plus image, the editor tools).
 * The levels each feature offers: only those something really applies (Home reads a Boost pin as the level when nobody says). Standard is always one (it means no change).
 * A feature without a level simply cannot be pinned to it. Add a level here in the same change that makes it do something. */
export const FEATURE_LEVELS: Record<Feature, Level[]> = {
  chat: ["reduced", "standard"],
  coding: ["standard", "boost", "max"],
  pictures: ["standard", "boost"],
  video: ["standard", "boost"],
  image: ["standard"],
  music: ["standard"],
};
export interface Pin { level: Level; set_by: string; since: number }
type ModeState = "stable" | "switching" | "failed";

export interface MaxSwitch {
  toMax(): Promise<void> | void;
  toNormal(): Promise<void> | void;
}

export interface FeatureModeRecord {
  feature: Feature;
  modes: FeatureMode[];
  mode: FeatureMode;
  target: FeatureMode;
  state: ModeState;
  held_by: string;
  since: number;
  grace_ms: number;
  releases_at: number | null;
  /** A pin exists: the level is held until it is released. */
  pinned: boolean;
  pin: Pin | null;
  level: Level;
  levels: Level[];
  /** True when something really applies the current level. A pin to a level nothing applies yet is only saved. */
  enforced: boolean;
  enforced_note: string | null;
  reason: string | null;
  max_available: boolean;
  max_unavailable_reason: string | null;
}

const NO_SWITCH_REASON = "No Max switch is built for this feature yet.";
const GRACE_ERROR = "The idle time must be between 1 minute and 8 hours.";
const MIN_GRACE_MS = 60_000, MAX_GRACE_MS = 28_800_000;

const DEFAULT_GRACE_MS: Record<Feature, number> = {
  chat: 180_000, coding: 600_000, pictures: 180_000, video: 180_000, image: 180_000, music: 180_000,
};

// chat and coding share one real swap, so only one of them may hold Max.
const SHARED_SWAPS: Feature[][] = [["chat", "coding"]];

/** What a level does to the machine besides Max's swap: chat's Reduced puts chat on its small model, coding's Boost holds working room. */
export interface LevelApplier { apply(): Promise<void> | void; clear(): Promise<void> | void }
export interface PinStore { load(): Partial<Record<Feature, Pin>>; save(pins: Partial<Record<Feature, Pin>>): void }

interface Config {
  now: () => number;
  switchers: Partial<Record<Feature, MaxSwitch>>;
  /** Appliers for the Reduced level, per feature. A feature without one cannot be pinned to Reduced. */
  reducers?: Partial<Record<Feature, LevelApplier>>;
  /** Appliers for the Boost level. A feature without one keeps Boost as a record Home reads. */
  boosters?: Partial<Record<Feature, LevelApplier>>;
  /** PIN-SAFETY-01: the automation's verdict on a pin, a sentence when the machine cannot hold it. Asked before a pin is saved. */
  checkPin?: (feature: Feature, level: Level, others: Array<{ feature: Feature; level: Level }>) => string | null;
  /** Pins survive a restart: saved after every change, read back at boot. */
  store?: PinStore;
  /** What the engine really runs, when there is an engine to ask. Null means unknown. */
  realMode?: (feature: Feature) => FeatureMode | null;
}

interface State {
  mode: FeatureMode;
  target: FeatureMode;
  state: ModeState;
  held_by: string;
  since: number;
  grace_ms: number;
  releases_at: number | null;
  pin: Pin | null;
  level: Level;
  reason: string | null;
}

let config: Config | null = null;
let states: Map<Feature, State> = new Map();

const defaultState = (feature: Feature): State => ({
  mode: "normal", target: "normal", state: "stable", held_by: "none",
  since: 0, grace_ms: DEFAULT_GRACE_MS[feature], releases_at: null,
  pin: null, level: "standard", reason: null,
});

export function configureFeatureModes(options: Config): void {
  config = options;
}
export function resetFeatureModesForTests(): void {
  config = null;
  states = new Map(FEATURES.map((f) => [f, defaultState(f)]));
}

resetFeatureModesForTests();

function resolve(feature: Feature): State {
  if (!FEATURES.includes(feature)) {
    throw new Error(`Unknown feature. Use one of: ${FEATURES.join(", ")}.`);
  }
  let st = states.get(feature);
  if (!st) {
    st = defaultState(feature);
    states.set(feature, st);
  }
  return st;
}
const nowMs = () => (config ? config.now() : Date.now());
const switcherFor = (feature: Feature) => config?.switchers[feature] ?? undefined;
/** A pinned Max has no timer; an automatic one ends after its idle time. */
const releaseAt = (st: State, from: number): number | null => (st.pin ? null : from + st.grace_ms);
function otherPins(feature: Feature): Array<{ feature: Feature; level: Level }> {
  return FEATURES.flatMap((f) => { const pin = states.get(f)?.pin; return f !== feature && pin ? [{ feature: f, level: pin.level }] : []; });
}
function savePins(): void {
  if (!config?.store) return;
  const pins: Partial<Record<Feature, Pin>> = {};
  for (const f of FEATURES) { const pin = states.get(f)?.pin; if (pin) pins[f] = pin; }
  try { config.store.save(pins); } catch { /* a pin that cannot be written is still held this run; the next change tries again */ }
}
const applierFor = (feature: Feature, level: Level): LevelApplier | undefined =>
  level === "reduced" ? config?.reducers?.[feature] : level === "boost" ? config?.boosters?.[feature] : undefined;
/** Ends what a Reduced or Boost pin applied (chat goes back to its full model unless another holder still keeps it small). */
async function clearApplied(feature: Feature, st: State): Promise<void> {
  if (st.pin) await applierFor(feature, st.pin.level)?.clear();
}
const label = (feature: Feature) => feature.charAt(0).toUpperCase() + feature.slice(1);
const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function enforcement(_feature: Feature, _level: Level, _maxAvailable: boolean): { enforced: boolean; enforced_note: string | null } {
  // Only levels something applies are offered, so every level a feature can hold is enforced (Max by the swap, Boost by Home reading the pin).
  return { enforced: true, enforced_note: null };
}

function view(feature: Feature, st: State): FeatureModeRecord {
  const available = Boolean(switcherFor(feature));
  return {
    feature, modes: ["normal", "max"], mode: st.mode, target: st.target,
    state: st.state, held_by: st.held_by, since: st.since, grace_ms: st.grace_ms,
    releases_at: st.releases_at, pinned: st.pin !== null, pin: st.pin, level: st.level,
    levels: FEATURE_LEVELS[feature], ...enforcement(feature, st.level, available), reason: st.reason,
    max_available: available, max_unavailable_reason: available ? null : NO_SWITCH_REASON,
  };
}

/** Adopts what the engine really runs into the records without touching any
 * switcher: a Max the engine lost is cleared, a Max the engine has but no
 * record knows about is adopted by the first feature of its shared group. */
function sync(): void {
  if (!config?.realMode) return;
  const now = nowMs();
  for (const feature of FEATURES) {
    const st = states.get(feature);
    if (!st || !switcherFor(feature) || st.state === "switching") continue;
    const real = config.realMode(feature);
    if (real === "normal" && st.mode === "max") {
      Object.assign(st, {
        mode: "normal", target: "normal", state: "stable", held_by: "none",
        since: now, releases_at: null, pin: null, level: "standard", reason: null,
      });
      savePins();
    } else if (real === "max") {
      const group = SHARED_SWAPS.find((g) => g.includes(feature)) ?? [feature];
      if (feature !== group[0] || group.some((m) => states.get(m)?.mode === "max")) continue;
      Object.assign(st, {
        mode: "max", target: "max", state: "stable", held_by: "unknown", level: "max",
        since: now, releases_at: releaseAt(st, now), reason: null,
      });
    }
  }
}

function checkGrace(graceMs: number | undefined): void {
  if (graceMs !== undefined && (graceMs < MIN_GRACE_MS || graceMs > MAX_GRACE_MS)) {
    throw new Error(GRACE_ERROR);
  }
}

function holderOfSharedMax(feature: Feature): Feature | undefined {
  const group = SHARED_SWAPS.find((g) => g.includes(feature));
  if (!group) return undefined;
  return group.find((other) => other !== feature && states.get(other)?.mode === "max");
}

async function goMax(feature: Feature, st: State, heldBy: string, graceMs?: number): Promise<State> {
  const sw = switcherFor(feature);
  if (!sw) throw new Error(NO_SWITCH_REASON);
  const holder = holderOfSharedMax(feature);
  if (holder) throw new Error(`${label(holder)} already holds Max. Release it first.`);
  st.grace_ms = graceMs ?? st.grace_ms;
  st.target = "max";
  st.state = "switching";
  try {
    await sw.toMax();
  } catch (err) {
    Object.assign(st, { mode: "normal", state: "failed", held_by: "none", releases_at: null, reason: message(err) });
    throw err;
  }
  Object.assign(st, { mode: "max", target: "max", state: "stable", level: "max", reason: null, held_by: heldBy, since: nowMs() });
  st.releases_at = releaseAt(st, st.since);
  return st;
}

async function goNormal(feature: Feature, st: State): Promise<State> {
  if (st.mode === "normal") return st;
  const sw = switcherFor(feature);
  if (!sw) throw new Error(NO_SWITCH_REASON);
  st.target = "normal";
  st.state = "switching";
  try {
    await sw.toNormal();
  } catch (err) {
    Object.assign(st, { mode: "max", state: "failed", reason: message(err) });
    throw err;
  }
  Object.assign(st, {
    mode: "normal", target: "normal", state: "stable", held_by: "none",
    since: nowMs(), releases_at: null, pin: null, level: "standard", reason: null,
  });
  return st;
}

export async function setFeatureMode(
  feature: Feature,
  mode: FeatureMode,
  options: { held_by: string; pinned?: boolean; grace_ms?: number },
): Promise<FeatureModeRecord> {
  sync();
  const st = resolve(feature);
  checkGrace(options.grace_ms);
  if (mode === "max") {
    if (options.pinned) {
      const refusal = config?.checkPin?.(feature, "max", otherPins(feature));
      if (refusal) throw new Error(refusal);
    }
    const was = st.pin;
    await clearApplied(feature, st);
    st.pin = options.pinned ? { level: "max", set_by: options.held_by, since: nowMs() } : null;
    try { await goMax(feature, st, options.held_by, options.grace_ms); } catch (err) { st.pin = was; throw err; }
  } else {
    await clearApplied(feature, st);
    await goNormal(feature, st);
    st.pin = null; st.level = "standard";
  }
  savePins();
  return view(feature, st);
}

/** Sets a feature to a level. Reduced and Boost are always pins (nothing ends them but a release); Standard
 * clears the pin unless `pinned` asks to hold Standard; Max keeps the idle timer unless it is pinned. */
export async function setFeatureLevel(
  feature: Feature,
  level: Level,
  options: { held_by: string; pinned?: boolean; grace_ms?: number },
): Promise<FeatureModeRecord> {
  const offered = FEATURE_LEVELS[resolveFeature(feature)];
  if (!offered.includes(level)) {
    throw new Error(`${label(feature)} has no ${level} level. Use one of: ${offered.join(", ")}.`);
  }
  if (level === "max") return setFeatureMode(feature, "max", options);
  sync();
  const st = resolve(feature);
  checkGrace(options.grace_ms);
  const pin = level !== "standard" || options.pinned === true;
  if (pin) {
    const refusal = config?.checkPin?.(feature, level, otherPins(feature));
    if (refusal) throw new Error(refusal);
  }
  if (level === "reduced" && !config?.reducers?.[feature]) throw new Error(`${label(feature)} has no reduced level here yet.`);
  await clearApplied(feature, st);
  await goNormal(feature, st);
  const applier = applierFor(feature, level);
  if (applier) {
    try { await applier.apply(); } catch (err) { st.pin = null; st.level = "standard"; throw err; }
  }
  st.level = level;
  st.pin = pin ? { level, set_by: options.held_by, since: nowMs() } : null;
  st.since = nowMs();
  if (options.grace_ms !== undefined) st.grace_ms = options.grace_ms;
  savePins();
  return view(feature, st);
}
const resolveFeature = (feature: Feature): Feature => { resolve(feature); return feature; };

export function touchFeatureMode(feature: Feature, options?: { inFlight?: number }): FeatureModeRecord {
  sync();
  const st = resolve(feature);
  if (st.mode === "max") {
    const busy = options?.inFlight !== undefined && options.inFlight > 0;
    st.releases_at = busy ? null : releaseAt(st, nowMs());
  }
  return view(feature, st);
}

export async function tickFeatureModes(): Promise<void> {
  sync();
  const now = nowMs();
  // A Reduced pin that could not be applied at boot (chat was still starting) is tried again every tick until it holds.
  for (const feature of FEATURES) {
    const st = states.get(feature);
    if (st?.pin?.level === "reduced" && st.state === "failed") {
      try { await config?.reducers?.[feature]?.apply(); Object.assign(st, { state: "stable", reason: null }); } catch (err) { st.reason = message(err); }
    }
  }
  for (const feature of FEATURES) {
    const st = states.get(feature);
    if (st && st.mode === "max" && st.releases_at !== null && st.releases_at <= now) {
      try { await goNormal(feature, st); } catch { /* goNormal already put the reason on the row; the next feature is still released and the next tick tries again */ }
    }
  }
}

export async function releaseFeatureMode(feature: Feature): Promise<FeatureModeRecord> {
  sync();
  const st = resolve(feature);
  await clearApplied(feature, st);
  await goNormal(feature, st);
  st.pin = null; st.level = "standard";
  savePins();
  return view(feature, st);
}
export function getFeatureMode(feature: Feature): FeatureModeRecord {
  sync();
  const st = resolve(feature);
  return view(feature, st);
}
export function listFeatureModes(): FeatureModeRecord[] {
  sync();
  return FEATURES.map((feature) => view(feature, resolve(feature)));
}

/** Boot: puts every saved pin back. A Reduced pin is applied again, a Max pin takes the machine again, Boost is only a record Home reads. A pin that cannot be
 * re-applied stays on its record as a failed state with the reason, so the page shows it instead of the pin quietly vanishing. */
export async function restoreFeaturePins(): Promise<void> {
  const saved = config?.store?.load() ?? {};
  for (const feature of FEATURES) {
    const pin = saved[feature];
    if (!pin || !FEATURE_LEVELS[feature].includes(pin.level)) continue;
    const st = resolve(feature);
    try {
      if (pin.level === "max") { st.pin = pin; await goMax(feature, st, pin.set_by); }
      else await applierFor(feature, pin.level)?.apply();
      st.pin = pin; st.level = pin.level; st.since = pin.since;
    } catch (err) {
      st.pin = pin; st.level = pin.level; st.state = "failed"; st.reason = message(err);
    }
  }
}
