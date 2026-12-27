// Every Stack setting, declared once (org SETTINGS.md) in the spec's
// StackSetting shape: a SettingsKey (home/spec) restricted to the Stack
// plus the value half. Home's generic renderer draws from
// `GET /stack/v1/settings`; values live in `meta`. A key marked
// `needs_restart` is held as pending until the next start. Per-engine
// keys and the per-role url bindings are part of the same declaration
// under their own sections.
import { eq, like } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { meta } from "@/db/schema";
import { defaultModelBudgetBytes, setGovernorMemorySettings, setIdleTtlSeconds } from "@/lib/governor";
import { setDownloadCapMbps, setDownloadHfAuth } from "@/lib/download";
import { heavyGate } from "@/lib/heavyGate";
import { NOTIFICATION_CATALOG, eventSettingKey } from "@/notify/catalog";
import { StackSetting } from "@maipai/spec/stack/ts/stack-setting.js";
import { bumpStackGeneration } from "@/lib/stackGeneration";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import { ENGINE_BINARIES } from "@/lib/engineCatalog";
import { partLabel } from "@/lib/partDefs";
import { setBudgetPercent } from "@/profiles";
import { ROLE_IDS, ROLES, HEAVY_ROLE, PICTURE_READER_ROLE, PRIMARY_ROLE } from "@/roles";
import { setRunOnChoices } from "@/lib/runOn";
import { defaultRolePriority, ROLE_PRIORITY_MAX, ROLE_PRIORITY_MIN, setRoleSwitches } from "@/lib/roleSwitches";

export type SettingValue = number | boolean | string;

/** The declaration half of a StackSetting: everything but the values. */
export type SettingDeclaration = Omit<StackSetting, "in_effect" | "pending"> & { copy?: { does: string; does_child?: string; does_teen?: string; title?: string; what_is_stored?: string; consent_adult_self?: string; consent_teen_self?: string; consent_child_parent?: string; consent_guest?: string; options?: Record<string, string>; option_labels?: Record<string, string> } };

export const SETTING_SECTIONS = [
  { id: "memory", label: "Memory" },
  { id: "roles", label: "Features" },
  { id: "updates", label: "Updates" },
  { id: "watches", label: "Podcast watches" },
  { id: "browser", label: "Hosted browser" },
  { id: "notifications", label: "Notifications" },
  { id: "runtime", label: "Runtime" },
  { id: "engines.llama_server", label: "llama-server" },
  { id: "engines.chat", label: "Chat engine" },
  { id: "engines.embed", label: "Embeddings engine" },
  { id: "engines.vision", label: "Vision engine" },
  { id: "engines.coding", label: "Coding engine" },
  { id: "engines.helper", label: "Helper" },
  { id: "engines.stt", label: "Voice in engine" },
  { id: "engines.tts", label: "Voice out engine" },
  { id: "engines.video", label: "Video engine" },
  { id: "engines.music", label: "Music engine" },
  { id: "engines.image", label: "Picture engine" },
] as const;

// A `url` binding: a server the person already runs, bound read-only to
// one role. Empty means no binding; the Stack then spawns its own engine
// for the role where it can.
export const URL_BINDING_ROLES = [PRIMARY_ROLE, "embed", PICTURE_READER_ROLE, "stt", "tts"] as const;
export type UrlBindingRole = typeof URL_BINDING_ROLES[number];

const stack = { scope: "device" as const, lives_in: "stack" as const, honoured_by: ["home", "bot"] as Array<"home" | "bot"> };

function urlBinding(role: UrlBindingRole, order: number): SettingDeclaration[] {
  return [
    { ...stack, key: `stack.engines.${role}.host_url`, selector: "text", default: "", label: "Server URL", help: `An OpenAI-shaped server you already run, used for ${role} instead of an engine the Stack starts. Leave empty to let the Stack manage the engine.`, section: { id: `engines.${role}`, order }, level: "advanced", needs_restart: true },
    { ...stack, key: `stack.engines.${role}.expected_version`, selector: "text", default: "", label: "Expected version", help: "Optional build string checked against the server's identity.", section: { id: `engines.${role}`, order: order + 10 }, level: "expert", needs_restart: true },
  ];
}

// Which roles the llama-server engine runs, and so which can choose where
// their layers live (STACK-EMBED-02). Declared once here; the launch, the
// fit plan and the settings page all read this one declaration.
export const GPU_LAYER_ROLES = [PRIMARY_ROLE, "embed", PICTURE_READER_ROLE] as const;
export type GpuLayerRole = typeof GPU_LAYER_ROLES[number];
export type GpuLayers = "all" | 0;

function gpuLayersSetting(role: GpuLayerRole): SettingDeclaration {
  return { ...stack, key: `stack.engines.${role}.gpu_layers`, selector: "select", range: { options: [{ value: "all", label: "Graphics chip (fastest)" }, { value: "0", label: "Processor (uses system memory, not graphics memory)" }] }, default: "all", label: "Where this model runs", help: "Choose the graphics chip for speed. Choose the processor when the graphics memory is too small or busy: the model then loads into the computer's regular memory and answers a little slower.", section: { id: `engines.${role}`, order: 7 }, level: "advanced", needs_restart: true };
}

/** Where a role's llama-server layers live, as the person chose it:
 * every layer on the accelerator (the default), or none (the processor). */
export function gpuLayersFor(role: string, values: Record<string, SettingValue> = settingValues()): GpuLayers {
  return (GPU_LAYER_ROLES as readonly string[]).includes(role) && String(values[`stack.engines.${role}.gpu_layers`]) === "0" ? 0 : "all";
}

/** ADMIN-04: every role can be turned off, and has an order (lower is served first when work waits for memory). One declaration, read by Home and the admin page. */
function roleSwitchSettings(): SettingDeclaration[] {
  return ROLE_IDS.flatMap((role, index): SettingDeclaration[] => [
    { ...stack, key: `stack.roles.${role}.enabled`, selector: "boolean", default: true, label: `${ROLES[role].label} on`, help: `When off, the Stack does not start ${ROLES[role].label.toLowerCase()} and refuses its work with that reason. A running engine is stopped.`, section: { id: "roles", order: index * 10 + 10 }, level: "basic", needs_restart: false },
    { ...stack, key: `stack.roles.${role}.run_on`, selector: "select", range: { options: [{ value: "auto", label: "Automatic" }, { value: "internal", label: "Internal GPU" }, { value: "external", label: "External GPU" }, { value: "cpu", label: "Processor" }] }, default: "auto", label: `${ROLES[role].label} runs on`, help: `Which kind of device ${ROLES[role].label.toLowerCase()} must use. Automatic lets the Stack choose. If the choice cannot be met the Stack falls back and says why. Set it in the feature's Location tab.`, section: { id: "roles", order: index * 10 + 12 }, level: "advanced", needs_restart: false },
    { ...stack, key: `stack.roles.${role}.run_on_ack`, selector: "boolean", default: false, label: `${ROLES[role].label}: stop when the external GPU is unplugged`, help: "Set when the person accepted that this feature stops if its external GPU is unplugged.", section: { id: "roles", order: index * 10 + 13 }, level: "expert", needs_restart: false },
    { ...stack, key: `stack.roles.${role}.priority`, selector: "number", range: { min: ROLE_PRIORITY_MIN, max: ROLE_PRIORITY_MAX }, default: defaultRolePriority(role), label: `${ROLES[role].label} priority`, help: `Where ${ROLES[role].label.toLowerCase()} stands when work waits for memory. A lower number is served first; roles of the same kind of work keep arrival order when equal.`, section: { id: "roles", order: index * 10 + 11 }, level: "advanced", needs_restart: false },
  ]);
}

export const SETTINGS: SettingDeclaration[] = [
  ...roleSwitchSettings(),
  { ...stack, key: "stack.storage.tidy_grace_hours", selector: "number", range: { min: 0, max: 8760 }, default: 24, label: "Storage tidy grace period", help: "How long a replacement must be ready before the Stack removes the older model.", section: { id: "storage", order: 10 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.storage.cache_guard_enabled", selector: "boolean", default: true, label: "Clean Stack temporary files", help: "Empty the Stack's own temporary files after they have been idle long enough.", section: { id: "storage", order: 20 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.storage.tmp_hours", selector: "number", range: { min: 1, max: 720 }, default: 6, label: "Temporary file age", help: "How many hours a temporary folder must be idle before the Stack cleans it.", section: { id: "storage", order: 30 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.storage.outside_cache_check", selector: "boolean", default: false, label: "Check outside Hugging Face cache", help: "Show a warning when a Hugging Face cache outside Stack storage may be taking space.", section: { id: "storage", order: 40 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.memory.budget_percent", selector: "number", range: { min: 1, max: 100 }, default: 100, label: "Share of this computer for AI", help: "How much of this computer the Stack may use for models and jobs, as a percent. At 100 it uses everything the computer can give it; at 50 a 128 GB computer is treated like a 64 GB one. The rest stays for the rest of the computer.", section: { id: "memory", order: 10 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.memory.keep_free_percent", selector: "number", range: { min: 1, max: 25 }, default: 8, label: "Memory kept free", help: "The share of this computer's memory the Stack always leaves free, as a percent, so the computer never freezes. It never goes below 8 GB or above a quarter of the computer. The Stack waits before starting picture and video work when less than this is left, and gives back what it holds if another program eats into it.", section: { id: "memory", order: 15 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.memory.low_water_pct", selector: "number", range: { min: 1, max: 99 }, default: 10, label: "Low memory percentage", help: "Warn when available memory falls below this percentage.", section: { id: "memory", order: 20 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.memory.low_water_floor_bytes", selector: "number", range: { min: 0, max: defaultModelBudgetBytes() }, default: 1_073_741_824, label: "Low memory floor", help: "Warn when available memory falls below this many bytes.", section: { id: "memory", order: 30 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.memory.sustained_polls", selector: "number", range: { min: 1, max: 20 }, default: 2, label: "Pressure confirmation polls", help: "How many low readings confirm memory pressure.", section: { id: "memory", order: 40 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.memory.watchdog", selector: "boolean", default: true, label: "Memory watchdog", help: "Watch the whole computer's memory, not only the Stack's own engines. When memory runs short the Stack waits before starting picture and video work, then stops it, and tells you what is using the memory. It never stops programs that are not the Stack's.", section: { id: "memory", order: 50 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.memory.shrink_for_waiting_jobs", selector: "boolean", default: true, label: "Let a waiting job shrink other roles", help: "When a picture, video or song job needs more memory than is free, the Stack makes room in steps: it puts idle models away first, then moves chat and voice to their smaller models and pauses the answer checker, voice, listening and search helpers one at a time, and only as a last step turns chat off. Each step waits for any request it would touch to finish. Everything comes back when the job ends. Off: the job waits until memory frees up on its own, and a job too big for what is left after chat is refused.", section: { id: "memory", order: 60 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.memory.reap_orphans", selector: "boolean", default: true, label: "Stop abandoned engines", help: "Stop an engine from this Stack's own engines folder that lost its parent program, has no one connected, and has been running 90 seconds or more. These hold gigabytes for nothing. Only the Stack's own engines are ever matched.", section: { id: "memory", order: 70 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.browser.enabled", selector: "boolean", default: true, label: "Allow hosted browser sessions", help: "Lets the Stack run a web browser in its own locked machine for agents and for you. It reaches the web only through the Stack's relay and your network routes, and a route that is down stops it. On by default (owner decision, 2026-11-29); nothing runs until a session is opened, and it needs the container system and the browser image.", section: { id: "browser", order: 10 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.browser.max_sessions", selector: "number", range: { min: 1, max: 4 }, default: 1, label: "Browser sessions at once", help: "How many hosted browser sessions may run at the same time. Each one is its own machine and uses its own memory.", section: { id: "browser", order: 20 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.browser.memory_gb", selector: "number", range: { min: 1, max: 8 }, default: 2, label: "Memory per browser session (GB)", help: "The most memory one browser session's machine may use. A heavy page needs about 350 MB; 2 GB leaves room for several tabs.", section: { id: "browser", order: 30 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.browser.idle_minutes", selector: "number", range: { min: 1, max: 120 }, default: 10, label: "Close an idle browser session after (minutes)", help: "A session nobody has used for this long is closed and its machine removed.", section: { id: "browser", order: 40 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.browser.download_mb", selector: "number", range: { min: 1, max: 2000 }, default: 200, label: "Largest browser download (MB)", help: "A session started with downloads on keeps files in a quarantine folder inside its own machine. A file over this size is cut off. Files are never opened, and they are removed when the session closes.", section: { id: "browser", order: 50 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.care.management", selector: "boolean", default: false, label: "Allow the Stack to change fans and power limits", help: "Reading temperatures and fan speeds is always on. When this is on, the admin page may hold a fan mode, Cooler Boost, a cooling pad speed or a graphics card power limit for a short time. Every change ends by itself and goes back to automatic, and any critical temperature gives control back at once. Needs the root helper installed on this computer.", section: { id: "care", order: 10 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.care.lease_minutes", selector: "number", range: { min: 1, max: 240 }, default: 15, label: "How long a hardware change holds (minutes)", help: "After this long a changed fan or power limit returns to automatic on its own.", section: { id: "care", order: 20 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.osupdates.apply", selector: "boolean", default: false, label: "Allow the Stack to install operating system updates", help: "The Stack always lists this computer's pending updates. When this is on, the Stack page may install them when you click Apply. It never restarts the computer. Needs the root helper installed on this computer (Linux only; on a Mac, install updates in System Settings).", section: { id: "osupdates", order: 10 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.watches.enabled", selector: "boolean", default: true, label: "Watch podcast feeds", help: "When off, the Stack stops checking the feeds Home asked it to watch and stops downloading and analysing their episodes. Nothing is forgotten: switch it on again and the watches carry on.", section: { id: "watches", order: 10 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.watches.max_concurrent", selector: "number", range: { min: 1, max: 4 }, default: 1, label: "Episodes analysed at once", help: "How many watched episodes the Stack hands to its media queue at the same time. The media queue itself runs one job at a time, so more than 1 only keeps it from going idle between episodes.", section: { id: "watches", order: 20 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.updates.enabled", selector: "boolean", default: true, label: "Tell me when updates are available", help: "On by default. The Stack reads public release information from GitHub (at most every 12 hours) to tell you when a newer Stack, engine or model index exists. Nothing is downloaded or installed until you click Update. Turn this off and the Stack makes none of these requests.", section: { id: "updates", order: 10 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.updates.model_host", selector: "text", default: "https://huggingface.co", label: "Model host", help: "Where model files are downloaded from: Hugging Face, or a mirror you run.", section: { id: "updates", order: 20 }, level: "advanced", needs_restart: false },
  // Secret like the voice cloning token: encrypted at rest, never returned
  // by the settings route, and used only by the Stack's own downloads.
  { ...stack, key: "stack.updates.hf_token", selector: "text", default: "", label: "Hugging Face token", help: "Lets the Stack download models that Hugging Face keeps behind a token. Stored encrypted; the Stack never shows it again.", section: { id: "updates", order: 25 }, level: "advanced", needs_restart: false, secret: true },
  ...NOTIFICATION_CATALOG.map((entry, index): SettingDeclaration => ({ ...stack, key: eventSettingKey(entry.id), selector: "boolean", default: entry.default_on, label: `Tell me: ${(entry.template.split(". ")[0] ?? entry.id).replace(/\.$/, "")}`, help: "When on, this event is sent to every notifier that carries it, and always appears on the admin page.", section: { id: "notifications", order: 100 + index }, level: "advanced", needs_restart: false })),
  { ...stack, key: "stack.notify.quiet_from", selector: "text", default: "", label: "Quiet hours start", help: "A time like 22:00. Between the start and end, only urgent messages are sent now; the rest wait until the end. Leave both empty for no quiet hours.", section: { id: "notifications", order: 10 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.notify.quiet_to", selector: "text", default: "", label: "Quiet hours end", help: "A time like 07:00. Leave empty for no quiet hours.", section: { id: "notifications", order: 20 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.notify.digest_time", selector: "text", default: "09:00", label: "Daily summary time", help: "Good-to-know messages are batched into one message at this time each day. Use a time like 09:00.", section: { id: "notifications", order: 30 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.notify.repeat_critical", selector: "boolean", default: false, label: "Repeat urgent messages", help: "While an urgent problem stays open, send the message again every 6 hours.", section: { id: "notifications", order: 40 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.runtime.self_heal", selector: "boolean", default: true, label: "Restart engines that crash", help: "When a chat, embed, voice or speech engine stops on its own, the Stack restarts it by itself (2 seconds, then 10, 30 and 120 seconds), checks that it answers, and stops trying after 5 failures in 30 minutes. It waits while an install or update runs, or while the computer is low on memory.", section: { id: "runtime", order: 12 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.runtime.idle_unload_minutes", selector: "number", range: { min: 1, max: 1440 }, default: 30, label: "Unload after idle", help: "Minutes without a request before a resident engine is unloaded.", section: { id: "runtime", order: 10 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.runtime.idle_unload_on_battery_minutes", selector: "number", range: { min: 1, max: 1440 }, default: 10, label: "Unload after idle on battery", help: "The same limit while the computer runs on battery.", section: { id: "runtime", order: 20 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.runtime.keep_warm", selector: "boolean", default: true, label: "Keep models ready", help: "Load the chat, memory and voice models when the Stack starts and keep them in memory, so the first message is not slow. Costs the memory those models use all the time. Models that do not fit stay on-demand. On battery they still unload after the idle time.", section: { id: "runtime", order: 15 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.runtime.download_cap_mbps", selector: "number", range: { min: 0, max: 100_000 }, default: 0, label: "Download cap", help: "Maximum download speed in Mbps. Zero means no cap.", section: { id: "runtime", order: 30 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.runtime.port", selector: "number", range: { min: 1, max: 65535 }, default: 8770, label: "Port", help: "The loopback port the Stack listens on after the next start.", section: { id: "runtime", order: 40 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.admin.server_name", selector: "text", default: "", label: "Server name", help: "The name the admin page shows for this Stack, so you can tell one Stack from another. Leave empty to use this computer's own name.", section: { id: "runtime", order: 49 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.admin.tailscale", selector: "boolean", default: false, label: "Admin page over Tailscale", help: "Also serve the admin page on this computer's Tailscale address (the 100.x address of your own tailnet), never on the home network. Every request there needs the admin password. Off by default.", section: { id: "runtime", order: 50 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.admin.allow_reboot", selector: "boolean", default: false, label: "Allow restarting the computer from the admin page", help: "When on, a signed-in admin (or Home) may restart this whole computer through the Stack. Off by default: the Stack then refuses and nothing restarts. Turn it on only if you need to reach this computer when nothing else works.", section: { id: "runtime", order: 51 }, level: "expert", needs_restart: false },
  // The chat wire's engine (STACK-93, ENGINE-MLX-01): `auto` is
  // llama-server on every tier (ENGINE-MLX-02; oMLX is opt-in); a name picks that engine. All are
  // installed side by side; the switch is this setting plus a restart, and
  // rollback is `llama-server`.
  { ...stack, key: "stack.engines.chat.engine", selector: "select", range: { options: [{ value: "auto", label: "Automatic (llama-server)" }, { value: "omlx", label: "oMLX (MLX, Apple silicon)" }, { value: "llama-server", label: "llama-server (GGUF, Metal)" }, { value: "mlx-serve", label: "mlx-serve (MLX, Apple silicon)" }, { value: "splash", label: "Splash 1.7.7 (Apple silicon M3 or newer)" }] }, default: "auto", label: "Chat engine", help: "Which engine answers the chat roles after the next restart. Automatic uses llama-server, which runs GGUF models on every computer and is the most reliable with tools in our tests. Choose Splash only on an M3 or newer Mac with macOS 26.4 and at least 36 GB of memory; it uses the installed Huihui chat model and its draft, keeps a bounded local cache, and llama-server takes over if it cannot start.", section: { id: "engines.chat", order: 5 }, level: "advanced", needs_restart: true, copy: { does: "Choose Splash 1.7.7 for chat on a supported Mac. It runs the installed Huihui model and draft, keeps a bounded local cache that is emptied at launch, and uses llama-server if Splash cannot start." } },
  { ...stack, key: "stack.engines.chat.thinking_budget_ceiling", selector: "number", range: { min: 0, max: 32768 }, default: 2000, label: "Most thinking per answer", help: "The most tokens Splash may spend thinking before it answers. 0 turns thinking off.", section: { id: "engines.chat", order: 8 }, level: "advanced", needs_restart: true },
  { ...stack, key: "stack.engines.chat.max_memory_headroom_gb", selector: "number", range: { min: 4, max: 64 }, default: 12, label: "Chat memory headroom", help: "Room above the chat model's own need that Splash may fill with its conversation cache. Chat is counted for the model plus this room, so other engines never plan on it; raise it if long answers are cut off, or lower it if pictures, video or songs need more room. This cap and the automatic chat restart lift the chat role's resource-management R1 policy.", section: { id: "engines.chat", order: 10 }, level: "advanced", needs_restart: true },
  { ...stack, key: "stack.engines.chat.maintenance_restart_hours", selector: "number", range: { min: 0, max: 168 }, default: 12, label: "Refresh chat every", help: "Restart chat after this many hours in a quiet window to clear Splash's growing cache. Set to 0 to turn scheduled restarts off.", section: { id: "engines.chat", order: 11 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.engines.chat.memory_ceiling_factor", selector: "number", range: { min: 1.05, max: 2.0 }, default: 1.15, label: "Chat memory restart point", help: "Restart chat after its measured memory stays above this multiple of its Metal cap for two checks. Raise it to let chat use more cache before a restart.", section: { id: "engines.chat", order: 12 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.engines.chat.lanes", selector: "number", range: { min: 1, max: 8 }, default: 4, label: "Chat requests at once", help: "How many chat requests the Splash engine answers at the same time. Every one keeps the full chat window, so the memory it needs grows with each lane; the Stack lowers the lanes first when memory is short.", section: { id: "engines.chat", order: 10 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.engines.chat.context_length", selector: "number", range: { min: 32768, max: 262144 }, default: 131072, label: "Chat window", help: "The most text, in tokens, the chat model can hold at once. The Stack starts with a smaller window when memory is short.", section: { id: "engines.chat", order: 9 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.engines.llama_server.context_length", selector: "number", range: { min: 0, max: 262_144 }, default: 0, label: "Context length", help: "Zero chooses the largest context that fits this computer and model; enter a positive value to set it explicitly.", section: { id: "engines.llama_server", order: 10 }, level: "advanced", needs_restart: true },
  { ...stack, key: "stack.engines.llama_server.slots", selector: "number", range: { min: 0, max: 16 }, default: 0, label: "Parallel slots", help: "How many requests the engine can serve concurrently. Zero chooses automatically for each role.", section: { id: "engines.llama_server", order: 20 }, level: "advanced", needs_restart: true },
  { ...stack, key: "stack.engines.llama_server.slot_negligible_percent", selector: "number", range: { min: 1, max: 50 }, default: 10, label: "Extra slot memory threshold (%)", help: "Auto adds slots when each extra slot uses less than this share of the model's one-slot memory.", section: { id: "engines.llama_server", order: 21 }, level: "advanced", needs_restart: true },
  { ...stack, key: "stack.engines.llama_server.auto_slots_max", selector: "number", range: { min: 1, max: 16 }, default: 8, label: "Maximum automatic slots", help: "The most requests auto may configure for a llama-server role, subject to memory admission.", section: { id: "engines.llama_server", order: 22 }, level: "advanced", needs_restart: true },
  ...(["chat", "judge", "router", "embed", "rerank"] as const).map((role, index) => ({ ...stack, key: `stack.roles.${role}.slots`, selector: "number" as const, range: { min: 0, max: 16 }, default: 0, label: `${role[0]!.toUpperCase()}${role.slice(1)} requests at once`, help: "How many requests this role serves at the same time. Zero chooses automatically unless the global llama-server slot setting is explicitly set.", section: { id: `roles.${role}`, order: 30 + index }, level: "advanced" as const, needs_restart: true })),
  { ...stack, key: "stack.engines.llama_server.threads", selector: "number", range: { min: 0, max: 256 }, default: 0, label: "CPU threads", help: "CPU threads used by the engine. Zero lets the engine choose.", section: { id: "engines.llama_server", order: 30 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.engines.llama_server.cache_ram_mb", selector: "number", range: { min: 0, max: 1_048_576 }, default: 0, label: "Cache RAM", help: "The most memory, in megabytes, a chat process may use to remember earlier prompts. Zero uses the Stack default of 1024. A larger value speeds up returning to an old conversation and takes that memory from video and pictures.", section: { id: "engines.llama_server", order: 40 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.engines.llama_server.speculative_ngram", selector: "select", range: { options: [{ value: "off", label: "Off" }, { value: "simple", label: "On (n-gram lookup)" }, { value: "mod", label: "On (n-gram model)" }] }, default: "off", label: "Faster repeated text", help: "Lets chat guess the next words from text it has already seen in the conversation and check the guess in one step. Answers that copy or lightly edit earlier text (rewriting a file, repeating a table) came out about 1.4 to 1.5 times faster in the Stack's measurement; ordinary answers were not slowed. Measured on one small model only, so it is off until you choose it. Pictures and embeddings never use it.", section: { id: "engines.llama_server", order: 55 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.engines.llama_server.flash_attention", selector: "boolean", default: true, label: "Flash attention", help: "Use the faster attention implementation when supported.", section: { id: "engines.llama_server", order: 50 }, level: "advanced", needs_restart: true },
  // MODEL-SWITCH-01: the chat model the person chose in Home (Settings, Models). Empty means the machine tier's own model. Written by the Stack when a chat model is loaded from Home, so the choice survives a restart; a model that is no longer installed falls back to the tier's model.
  { ...stack, key: "stack.engines.chat.model", selector: "text", default: "", label: "Chat model", help: "The id of the installed chat model to run. Leave empty for the model this computer's memory size gets by default. Home sets this when you choose a chat model in Settings, Models.", section: { id: "engines.chat", order: 7 }, level: "expert", needs_restart: false },
  ...GPU_LAYER_ROLES.map(gpuLayersSetting),
  // The coding engine (CODE-STACK-01 S2): its own llama-server process,
  // loaded by the first coding request and unloaded when idle.
  // ENGINE-IDLE-01: how long a generator's worker stays loaded after its last job (src/lib/engineIdle.ts).
  { ...stack, key: "stack.engines.video.keep_warm_minutes", selector: "number", range: { min: 1, max: 1440 }, default: 2, label: "Keep video ready", help: "Minutes the video model stays loaded after the last clip. The video models use 40 GB or more, so they leave after a short wait; a second clip started inside this time begins at once, a later one loads the model again first.", section: { id: "engines.video", order: 10 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.engines.music.keep_warm_minutes", selector: "number", range: { min: 1, max: 1440 }, default: 5, label: "Keep music ready", help: "Minutes the music model stays loaded after the last song.", section: { id: "engines.music", order: 10 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.engines.image.keep_warm_minutes", selector: "number", range: { min: 1, max: 1440 }, default: 10, label: "Keep pictures ready", help: "Minutes the picture model stays loaded after the last picture.", section: { id: "engines.image", order: 10 }, level: "advanced", needs_restart: false },
  // HELPER-01: the admin Helper's own process, loaded by the first message and unloaded after this many idle minutes.
  { ...stack, key: "stack.engines.helper.keep_warm_minutes", selector: "number", range: { min: 1, max: 60 }, default: 5, label: "Keep the Helper ready", help: "Minutes the Helper's model stays loaded after the last message. After that it unloads and the next message wakes it, which takes a few seconds.", section: { id: "engines.helper", order: 10 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.engines.coding.keep_warm_minutes", selector: "number", range: { min: 1, max: 1440 }, default: 15, label: "Keep coding warm", help: "Minutes the coding model stays loaded after its last request. After that it unloads and the next coding request loads it again, which takes a few seconds to a minute.", section: { id: "engines.coding", order: 10 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.engines.coding.thinking_budget_ceiling", selector: "number", range: { min: 0, max: 32768 }, default: 2000, label: "Most thinking per answer", help: "The most tokens the coding model may spend thinking before it answers. Uncapped thinking looped on some questions in testing. 0 turns thinking off.", section: { id: "engines.coding", order: 20 }, level: "advanced", needs_restart: true },
  { ...stack, key: "stack.engines.coding.client_sampling", selector: "boolean", default: false, label: "Coding: keep the caller's sampling", help: "For benchmarks only. Off: the Stack sets the coding model's sampling from its pin and drops what a caller sends. On: sampling a caller sends is kept and the pin fills only what is missing.", section: { id: "engines.coding", order: 25 }, level: "expert", needs_restart: false },
  { ...stack, key: "stack.engines.coding.slots", selector: "number", range: { min: 0, max: 8 }, default: 0, label: "Coding requests at once", help: "How many coding requests the model serves at the same time. 0 picks for this computer: 2 on a 128 GB Mac, 1 on a 64 GB one.", section: { id: "engines.coding", order: 30 }, level: "advanced", needs_restart: true },
  { ...stack, key: "stack.engines.coding.context_length", selector: "number", range: { min: 8192, max: 262144 }, default: 131072, label: "Coding window", help: "The most text, in tokens, the coding model can hold at once, shared by its requests. The Stack starts with a smaller window when memory is short.", section: { id: "engines.coding", order: 40 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.engines.coding.max_chat_context_length", selector: "number", range: { min: 32768, max: 262144 }, default: 262144, label: "Max chat window", help: "The most text, in tokens, the large Max chat model holds at once. It starts at 262,144 (256K), measured on a 128 GB computer with prompts up to 198K tokens answered and no memory trouble; a longer prompt waits longer for its first word (about two minutes at 198K, cached after). Lower it on a computer with less memory.", section: { id: "engines.coding", order: 45 }, level: "expert", needs_restart: true },
  { ...stack, key: "stack.engines.coding.yield_to_chat", selector: "boolean", default: true, label: "Coding waits for chat", help: "While a chat, voice or picture-reading request is being answered, the coding model pauses (for at most two minutes at a time) so chat stays as fast as when coding is idle. Coding answers finish a little later when you use both at once. Turn this off to let coding and chat run at the same time.", section: { id: "engines.coding", order: 50 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.engines.coding.engine", selector: "select", range: { options: [{ value: "auto", label: "Automatic (Splash where this Mac can run it)" }, { value: "splash", label: "Splash (Apple silicon M3 or newer, 36 GB or more)" }, { value: "llama-server", label: "llama-server (slower, runs everywhere)" }] }, default: "auto", label: "Coding engine", help: "Which engine answers coding requests, from the next time the coding model loads. Automatic uses Splash, about four times faster, on a Mac with an M3 chip or newer, 64 GB of memory or more and macOS 26.4 or later, and llama-server everywhere else. If Splash does not start, coding uses llama-server and a repair item says so. Choose llama-server to force the slower engine.", section: { id: "engines.coding", order: 5 }, level: "advanced", needs_restart: true },
  ...urlBinding(PRIMARY_ROLE, 10),
  ...urlBinding("embed", 10),
  ...urlBinding(PICTURE_READER_ROLE, 10),
  ...urlBinding("stt", 10),
  ...urlBinding("tts", 10),
  // The voice engine (VOICE-STUDIO-01): one setting picks the engine behind
  // the tts role. `auto` is the tier's default (Chatterbox Turbo on 64 GB
  // and up, Pocket TTS below); an engine that is not installed or fails to
  // start falls back to Pocket TTS and says why on the role.
  { ...stack, key: "stack.voice.delivery.adaptive", selector: "boolean", default: true, label: "Smooth speech when busy", help: "When the computer is busy, the Stack makes a whole spoken reply first and then plays it with a short pause in front, so the voice does not stutter. When things calm down it goes back to speaking as it is made. Turn off to always speak as it is made.", section: { id: "engines.tts", order: 40 }, level: "basic", needs_restart: false },
  { ...stack, key: "stack.voice.delivery.rtf_high", selector: "number", range: { min: 0.1, max: 5 }, default: 0.7, label: "Slow-voice limit", help: "Switch to whole-reply delivery when making speech takes this many seconds per second of audio, averaged over the last 5 replies.", section: { id: "engines.tts", order: 41 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.delivery.rtf_low", selector: "number", range: { min: 0.1, max: 5 }, default: 0.5, label: "Calm-voice limit", help: "A reply counts as calm when making it took fewer than this many seconds per second of audio.", section: { id: "engines.tts", order: 42 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.delivery.load_high", selector: "number", range: { min: 0.1, max: 10 }, default: 0.8, label: "Busy-computer limit", help: "Switch to whole-reply delivery at this processor load when recent replies are not being made faster than they play, or there are not enough replies to tell.", section: { id: "engines.tts", order: 43 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.delivery.load_low", selector: "number", range: { min: 0.1, max: 10 }, default: 0.6, label: "Calm-computer limit", help: "A reply counts as calm only when the processor load per core is below this value.", section: { id: "engines.tts", order: 44 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.delivery.calm_utterances", selector: "number", range: { min: 1, max: 20 }, default: 3, label: "Calm replies needed", help: "How many calm replies in a row bring back speaking as it is made.", section: { id: "engines.tts", order: 45 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.delivery.preroll_ms", selector: "number", range: { min: 0, max: 2000 }, default: 300, label: "Pause before whole replies (milliseconds)", help: "The silence placed in front of a whole-reply delivery so playback starts with a small cushion.", section: { id: "engines.tts", order: 46 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.training.epochs", selector: "number", range: { min: 10, max: 400 }, default: 100, label: "Converter training length (rounds)", help: "How many rounds of learning a made voice's converter gets. More rounds follow the voice more closely and take longer; about 100 suits a few minutes of clean speech.", section: { id: "engines.tts", order: 60 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.training.save_every", selector: "number", range: { min: 5, max: 100 }, default: 20, label: "Converter checkpoint interval (rounds)", help: "How often training keeps a copy, so a person can pick an earlier one if the last rounds sound worse.", section: { id: "engines.tts", order: 61 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.training.batch_size", selector: "number", range: { min: 1, max: 16 }, default: 4, label: "Converter training batch size", help: "How many pieces of speech training learns from at once. A larger number is faster and needs more memory.", section: { id: "engines.tts", order: 62 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.training.min_clean_minutes", selector: "number", range: { min: 1, max: 60 }, default: 10, label: "Clean speech a converter needs (minutes)", help: "How much clean speech Home asks for before it offers to train a converter. Less works for a rough copy.", section: { id: "engines.tts", order: 63 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.training.max_hours", selector: "number", range: { min: 1, max: 48 }, default: 6, label: "Longest converter training (hours)", help: "A training that runs longer than this is stopped and reported as failed.", section: { id: "engines.tts", order: 64 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.prep.silence_db", selector: "number", range: { min: -70, max: -10 }, default: -35, label: "Silence level for splitting clips (dB)", help: "How quiet a stretch must be to count as a pause when a recording is cut into pieces of speech.", section: { id: "engines.tts", order: 65 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.prep.min_gap_seconds", selector: "number", range: { min: 0.1, max: 2 }, default: 0.3, label: "Pause length that splits clips (seconds)", help: "How long a pause must last before a recording is cut there.", section: { id: "engines.tts", order: 66 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.prep.min_piece_seconds", selector: "number", range: { min: 0.3, max: 5 }, default: 0.8, label: "Shortest piece of speech kept (seconds)", help: "Shorter pieces are dropped when clips are prepared.", section: { id: "engines.tts", order: 67 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.prep.max_piece_seconds", selector: "number", range: { min: 3, max: 30 }, default: 12, label: "Longest piece of speech kept (seconds)", help: "Longer stretches are cut into equal parts.", section: { id: "engines.tts", order: 68 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.prep.reference_min_seconds", selector: "number", range: { min: 1, max: 30 }, default: 3, label: "Shortest voice reference (seconds)", help: "The least speech a built reference may hold.", section: { id: "engines.tts", order: 69 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.prep.reference_max_seconds", selector: "number", range: { min: 5, max: 60 }, default: 30, label: "Longest voice reference (seconds)", help: "The most speech a built reference may hold.", section: { id: "engines.tts", order: 70 }, level: "advanced", needs_restart: false },
  { ...stack, key: "stack.voice.engine", selector: "select", range: { options: [{ value: "auto", label: "Best for this computer" }, { value: "chatterbox-turbo", label: `${partLabel("chatterbox-turbo-fp16")} (expressive: laughs, sighs, coughs; needs about 5 GB)` }, { value: "pocket", label: `${partLabel("pocket-tts-english")} (small and fast, no sound effects)` }, { value: "voxcpm2", label: `${partLabel("voxcpm2-bf16")} (very natural, copies a voice from a recording; needs about 7 GB and its optional download)` }, { value: "higgs-v3", label: `${partLabel("higgs-v3-tts")} (copies a voice from a recording and its words, closest in listening tests; needs about 10 GB and its optional download)` }, { value: "voxcpm2-reduced", label: `${partLabel("voxcpm2-4bit")} (the same voice in a smaller size; needs about 4.5 GB and its optional download)` }] }, default: "auto", label: "Voice engine", help: `Which engine speaks after the next restart of the voice engine. Best for this computer picks ${partLabel("chatterbox-turbo-fp16")} where there is room for it and ${partLabel("pocket-tts-english")} elsewhere. ${partLabel("voxcpm2-bf16")} is never picked for you: choose it by name after installing its optional voice row. If the chosen engine is missing or will not start, the voice stays on ${partLabel("pocket-tts-english")}.`, section: { id: "engines.tts", order: 5 }, level: "basic", needs_restart: true },
  // Secret: encrypted at rest, never returned by the settings route, and
  // used by the Stack's own fetch of the gated cloning weights, never
  // handed to the engine (STACK-94c, 94d).
  { ...stack, key: "stack.engines.tts.hf_token", selector: "text", default: "", label: "Hugging Face token", help: "Lets voice cloning use the gated Pocket TTS weights. Stored encrypted; the Stack never shows it again.", section: { id: "engines.tts", order: 30 }, level: "advanced", needs_restart: true, secret: true },
  // Voice cloning (STACK-94d): with this on and a token set, the Stack
  // fetches the gated cloning weights once, before the engine's next
  // start; the engine itself runs offline always.
  { ...stack, key: "stack.engines.tts.voice_cloning", selector: "boolean", default: false, label: "Voice cloning", help: "Lets the voice engine speak in a voice from a recording (a family member's, a community voice). Needs a Hugging Face token and one download of the cloning weights; presets work without it.", section: { id: "engines.tts", order: 25 }, level: "advanced", needs_restart: true },
];

const byKey = new Map(SETTINGS.map((declaration) => [declaration.key, declaration]));

// The keys as the backend named them before the spec's StackSetting shape
// (58cae15 to the commit that added this). A row stored under one of them
// is renamed once at load so no stored value is orphaned (org: no data
// debt); the old row is deleted after the copy.
const RENAMED_KEYS: Record<string, string> = {
  systemLowWaterPct: "stack.memory.low_water_pct", systemLowWaterFloorBytes: "stack.memory.low_water_floor_bytes", systemSustainedPolls: "stack.memory.sustained_polls",
  updatesEnabled: "stack.updates.enabled", huggingFaceEndpoint: "stack.updates.model_host",
  idleUnloadMinutes: "stack.runtime.idle_unload_minutes", idleUnloadOnBatteryMinutes: "stack.runtime.idle_unload_on_battery_minutes", downloadCapMbps: "stack.runtime.download_cap_mbps", port: "stack.runtime.port",
  "engines.llama-server.contextLength": "stack.engines.llama_server.context_length", "engines.llama-server.slots": "stack.engines.llama_server.slots", "engines.llama-server.threads": "stack.engines.llama_server.threads", "engines.llama-server.cacheRamMb": "stack.engines.llama_server.cache_ram_mb", "engines.llama-server.flashAttention": "stack.engines.llama_server.flash_attention",
  ...Object.fromEntries(URL_BINDING_ROLES.flatMap((role) => [[`engines.${role}.hostUrl`, `stack.engines.${role}.host_url`], [`engines.${role}.expectedVersion`, `stack.engines.${role}.expected_version`]])),
};

export function migrateRenamedSettingKeys(): number {
  dropValuesCache();
  let moved = 0;
  for (const [oldKey, newKey] of Object.entries(RENAMED_KEYS)) {
    for (const [oldState, newState] of [["inEffect", "in_effect"], ["pending", "pending"]] as const) {
      const from = `settings.${oldKey}.${oldState}`;
      const row = db.select({ value: meta.value }).from(meta).where(eq(meta.key, from)).get();
      if (!row) continue;
      const to = `settings.${newKey}.${newState}`;
      if (!db.select({ key: meta.key }).from(meta).where(eq(meta.key, to)).get()) db.insert(meta).values({ key: to, value: row.value }).run();
      db.delete(meta).where(eq(meta.key, from)).run();
      moved++;
    }
  }
  return moved;
}
export const REMOVED_KEYS = ["stack.memory.model_budget_bytes", "stack.memory.reserve_gb", "modelBudgetBytes", "stack.storage.warn_free_gb", "stack.storage.critical_free_gb"] as const;
export function removeRetiredSettingKeys(): number {
  dropValuesCache();
  let removed = 0;
  for (const key of REMOVED_KEYS) for (const state of ["in_effect", "pending", "inEffect"] as const) {
    const rowKey = `settings.${key}.${state}`;
    if (db.select({ key: meta.key }).from(meta).where(eq(meta.key, rowKey)).get()) { db.delete(meta).where(eq(meta.key, rowKey)).run(); removed++; }
  }
  return removed;
}
migrateRenamedSettingKeys();
removeRetiredSettingKeys();

function metaKey(key: string, state: "in_effect" | "pending"): string { return `settings.${key}.${state}`; }
/** settingValues() is called on every status read, governor tick and request (selectedModel, processRoleFor), and rebuilding every declared setting cost about 3 ms. The map is kept until any setting row changes through this file, and for at most one second otherwise. */
var valuesCache: { at: number; value: Record<string, SettingValue> } | null = null;
function dropValuesCache(): void { valuesCache = null; }
function read(key: string): string | null { return db.select({ value: meta.value }).from(meta).where(eq(meta.key, key)).get()?.value ?? null; }
function write(key: string, value: unknown): void { dropValuesCache(); db.insert(meta).values({ key, value: JSON.stringify(value) }).onConflictDoUpdate({ target: meta.key, set: { value: JSON.stringify(value) } }).run(); }
/** What goes to disk: a secret's ciphertext, anything else as is. */
function stored(declaration: SettingDeclaration, value: SettingValue): SettingValue { return declaration.secret && typeof value === "string" && value !== "" ? encryptSecret(value) : value; }
/** What a reader outside the launch code sees of a secret: whether it is set. */
export const SECRET_SET = "set";
function redact(declaration: SettingDeclaration, value: SettingValue): SettingValue { return declaration.secret ? (typeof value === "string" && value !== "" ? SECRET_SET : "") : value; }
function clear(key: string): void { dropValuesCache(); db.delete(meta).where(eq(meta.key, key)).run(); }

function decode(value: string | null, declaration: SettingDeclaration): SettingValue {
  if (value === null) return declaration.default as SettingValue;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { parsed = value; }
  // A secret is stored encrypted; a blob that no longer decrypts (a
  // changed key) reads as unset rather than as ciphertext.
  if (declaration.secret && typeof parsed === "string" && parsed !== "") { try { parsed = decryptSecret(parsed); } catch { parsed = ""; } }
  return typeof parsed === "number" || typeof parsed === "boolean" || typeof parsed === "string" ? parsed : declaration.default as SettingValue;
}

function valueSchema(declaration: SettingDeclaration): z.ZodTypeAny {
  const range = (declaration.range ?? {}) as { min?: number; max?: number; options?: Array<{ value: string }> };
  if (declaration.selector === "boolean") return z.boolean();
  if (declaration.selector === "number") return z.number().int().min(range.min ?? Number.MIN_SAFE_INTEGER).max(range.max ?? Number.MAX_SAFE_INTEGER);
  if (declaration.selector === "select") return z.string().refine((value) => range.options?.some((option) => option.value === value) ?? false, "Invalid setting option");
  return z.string();
}

/** The declarations with their values. A secret's value is redacted to
 * `set` or empty unless `reveal` is asked for, which only the code that
 * hands the value to an engine's environment does. */
export function readSettings(options: { reveal?: boolean } = {}): StackSetting[] {
  return SETTINGS.map((declaration) => {
    const pending = read(metaKey(declaration.key, "pending"));
    const inEffect = decode(read(metaKey(declaration.key, "in_effect")), declaration);
    const pendingValue = pending === null ? null : decode(pending, declaration);
    // The option copy comes straight from the declaration's spec copy fields. The spec interpreter (describeSetting) reads a vocab file at import time, which a compiled binary does not carry.
    const described = declaration.key === "stack.engines.chat.engine" && declaration.copy ? { does: declaration.copy.does } : null;
    const { copy: _copy, ...stackDeclaration } = declaration;
    return StackSetting.parse({ ...stackDeclaration, ...(described ? { label: described.does, help: declaration.help } : {}), in_effect: options.reveal ? inEffect : redact(declaration, inEffect), pending: pendingValue === null ? null : options.reveal ? pendingValue : redact(declaration, pendingValue) });
  });
}

/** One setting's value as the person last set it: the pending value when a restart is waiting for it, else the value in effect. Cheap (two rows), for code that must follow a choice before the restart that applies it. */
export function settingIntent(key: string): SettingValue | undefined {
  const declaration = byKey.get(key);
  if (!declaration) return undefined;
  const pending = read(metaKey(key, "pending"));
  return decode(pending ?? read(metaKey(key, "in_effect")), declaration);
}

export function settingValues(): Record<string, SettingValue> {
  const now = Date.now();
  if (valuesCache && now - valuesCache.at < 1000) return { ...valuesCache.value };
  const value = Object.fromEntries(readSettings({ reveal: true }).map((setting) => [setting.key, setting.in_effect as SettingValue]));
  valuesCache = { at: now, value };
  return { ...value };
}

/** The values a spawned engine's launch reads: every key under its
 * section, with the prefix stripped (`context_length`, not
 * `stack.engines.llama_server.context_length`). */
export function engineSettingValues(section: string): Record<string, SettingValue> {
  const prefix = `stack.${section}.`;
  return Object.fromEntries(readSettings({ reveal: true }).filter((setting) => setting.key.startsWith(prefix)).map((setting) => [setting.key.slice(prefix.length), setting.in_effect as SettingValue]));
}

/** Explicit per-role/global slot overrides. Auto selection is model and governor dependent. */
export function roleSlotOverride(role: string, values: Record<string, SettingValue> = settingValues()): { slots: number | null; source: "set for this role" | "global setting" | "auto" } {
  const perRole = Number(values[`stack.roles.${role}.slots`] ?? 0);
  const global = Number(values["stack.engines.llama_server.slots"] ?? 0);
  if (perRole > 0) return { slots: perRole, source: "set for this role" };
  if (global > 0) return { slots: global, source: "global setting" };
  return { slots: null, source: "auto" };
}

export function roleSlots(role: string, values: Record<string, SettingValue> = settingValues()): number {
  return roleSlotOverride(role, values).slots ?? 1;
}

export function configuredRoleSlots(role: string, values: Record<string, SettingValue> = settingValues()): number | null {
  return roleSlotOverride(role, values).slots;
}

/** A chat engine with no pinned build for this machine cannot be chosen:
 * the value would apply at the restart and leave every chat-wire role
 * with no engine until someone flipped it back. */
function refuseUnservable(key: string, value: SettingValue): void {
  if (key !== "stack.engines.chat.engine") return;
  const declaration = byKey.get(key)!;
  // A value already in effect (a client writing every setting back, the
  // default on a machine with no chat pin at all) is not a change to refuse.
  if (value === decode(read(metaKey(key, "in_effect")), declaration)) return;
  // `auto` always resolves to an engine that can run; oMLX is a managed
  // environment (no archive pin), served on Apple silicon only.
  if (value === "auto") return;
  const servable = value === "omlx" ? process.platform === "darwin" && process.arch === "arm64" : value === "splash" ? ENGINE_BINARIES.some((pin) => pin.name === "splash-chat" && pin.platform === process.platform && pin.arch === process.arch) : ENGINE_BINARIES.some((pin) => pin.name === value && pin.platform === process.platform && pin.arch === process.arch);
  if (!servable) throw new Error(`${value} has no pinned build for ${process.platform} ${process.arch}; the chat engine stays as it is.`);
}
type SettingWriteListener = (key: string, value: SettingValue) => void;
const writeListeners: SettingWriteListener[] = [];
/** A module that keeps a second copy of a setting's meaning (the model choices mirror the chat, coding and voice settings) hears each write here, once it is stored. */
export function onSettingWritten(listener: SettingWriteListener): void { writeListeners.push(listener); }
export function updateSettings(values: Record<string, unknown>): StackSetting[] {
  for (const key of Object.keys(values)) if (!byKey.has(key)) throw new Error(`Unknown Stack setting: ${key}`);
  // Every value is validated before any is written, so a bad second key
  // never leaves the first one half-applied.
  const validated = Object.entries(values).map(([key, raw]) => { const declaration = byKey.get(key)!; const value = valueSchema(declaration).parse(raw) as SettingValue; refuseUnservable(key, value); return { key, declaration, value }; });
  const changed: string[] = [];
  for (const { key, declaration, value } of validated) {
    // A client that reads the settings and writes them all back sends a
    // secret as its redaction, for the in-effect and the pending value
    // alike; that is "unchanged" and touches neither row.
    if (declaration.secret && value === SECRET_SET) continue;
    const inEffect = decode(read(metaKey(key, "in_effect")), declaration);
    if (declaration.needs_restart) {
      // Pending only: nothing running changed yet; applyPendingSettings bumps.
      if (value === inEffect) clear(metaKey(key, "pending"));
      else write(metaKey(key, "pending"), stored(declaration, value));
    } else if (value !== inEffect) { write(metaKey(key, "in_effect"), stored(declaration, value)); changed.push(key); }
  }
  if (changed.length > 0) bumpStackGeneration(`settings changed: ${changed.join(", ")}`);
  applySettingsToRuntime();
  for (const { key, value } of validated) for (const listener of writeListeners) listener(key, value);
  return readSettings();
}

/** Promotes every pending value; called at start (after the service
 * manager restarted the process) and by `POST /stack/v1/settings/apply`. */
export function applyPendingSettings(): StackSetting[] {
  let applied = 0;
  for (const declaration of SETTINGS) {
    const pending = read(metaKey(declaration.key, "pending"));
    if (pending === null) continue;
    // The pending row is already in its stored form; it moves as is.
    write(metaKey(declaration.key, "in_effect"), JSON.parse(pending) as SettingValue);
    clear(metaKey(declaration.key, "pending"));
    applied++;
  }
  if (applied > 0) bumpStackGeneration(`${applied} pending setting(s) applied`);
  applySettingsToRuntime();
  return readSettings();
}

/** Pushes the live-applied values into the modules that consume them,
 * so neither the governor nor the downloader reads configuration itself. */
export function applySettingsToRuntime(): void {
  const values = settingValues();
  setGovernorMemorySettings({
    budgetPercent: Number(values["stack.memory.budget_percent"]),
    systemLowWaterPct: Number(values["stack.memory.low_water_pct"]) / 100,
    systemLowWaterFloorBytes: Number(values["stack.memory.low_water_floor_bytes"]),
    systemSustainedPolls: Number(values["stack.memory.sustained_polls"]),
    shrinkLadder: values["stack.memory.shrink_for_waiting_jobs"] !== false,
  });
  setBudgetPercent(Number(values["stack.memory.budget_percent"]));
  setDownloadCapMbps(Number(values["stack.runtime.download_cap_mbps"]));
  // The Hugging Face login for gated model downloads; the voice cloning token serves as the fallback. settingValues reveals secrets, so the plaintext stays inside this push.
  setDownloadHfAuth(String(values["stack.updates.model_host"]), String(values["stack.updates.hf_token"]) || String(values["stack.engines.tts.hf_token"]));
  // The coding engine idles out after its own keep-warm minutes, not the governor-wide limit (CODE-STACK-01 S2).
  setIdleTtlSeconds(HEAVY_ROLE, Number(values["stack.engines.coding.keep_warm_minutes"]) * 60);
  setIdleTtlSeconds("helper", Math.max(1, Number(values["stack.engines.helper.keep_warm_minutes"])) * 60);
  // Turning the coding engine's yield to chat off continues it at once if chat has it stopped (CODE-STACK-01 S3b).
  heavyGate.recheck();
  setRoleSwitches({
    disabled: ROLE_IDS.filter((role) => values[`stack.roles.${role}.enabled`] === false),
    priority: Object.fromEntries(ROLE_IDS.map((role) => [role, Number(values[`stack.roles.${role}.priority`])])),
  });
  setRunOnChoices({
    choice: Object.fromEntries(ROLE_IDS.map((role) => [role, String(values[`stack.roles.${role}.run_on`])])),
    ack: ROLE_IDS.filter((role) => values[`stack.roles.${role}.run_on_ack`] === true),
  });
}

export function __resetSettingsForTests(): void {
  dropValuesCache();
  db.delete(meta).where(like(meta.key, "settings.%")).run();
  // The model choices mirror the chat and voice settings into the Standard pick (choiceResolver.ts); a reset setting must not leave its copy behind.
  db.delete(meta).where(eq(meta.key, "choices.picks")).run();
  applySettingsToRuntime();
}
