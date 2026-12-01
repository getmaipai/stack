// ACTIVITY-01. What the Stack is doing now, in one read: jobs running, waiting and finished lately, the engines holding memory, and how the computer is
// doing. A join over what the Stack already keeps (the job table, the memory governor, the engine rows, the health list, hardware care); it starts no work,
// adds no store and reads nothing from disk. Every number is the Stack's own; a time left it cannot know is null, never guessed.
// The Adult lock applies: an adult job is read through `jobView`, so it shows kind, state, percent and place in line, and nothing of what it is making.
import { StackActivity, type StackActivityItem } from "@maipai/spec/stack/ts/stack-activity.js";
import { jobView } from "@/lib/adultView";
import { getGovernorStatus } from "@/lib/governor";
import { list as listHealth } from "@/lib/health";
import { isPausableJob, jobSource, jobStartedAt, listJobs, type Job } from "@/lib/jobs";
import { memoryLevel } from "@/lib/memoryState";
import { stackHealthWord } from "@/lib/stackStatus";
import { JOB_LABELS } from "@/lib/jobsCatalog";
import { overview as careOverview } from "@/care/registry";
import { engineRows } from "@/routes/resources";

const RECENT_MAX = 20;
const ETA_MIN_PERCENT = 5;

/** The plain name a person sees for a job: the make job's own name, else a word for the kind. */
export function activityLabel(job: Pick<Job, "kind" | "input">): string {
  const name = (job.input as { job?: unknown } | null)?.job;
  if (typeof name === "string" && name in JOB_LABELS) return JOB_LABELS[name as keyof typeof JOB_LABELS];
  const kind = job.kind;
  if (/^(model|engine|component|lora|image)\.(install|stage|update|move)|^model\.update|^component|^lora\./.test(kind)) return "Download";
  if (/video|clip/.test(kind)) return "Video generation";
  if (/^image|picture|sheet/.test(kind)) return "Picture";
  if (/music|song|stems|sound|tts|audio|voice/.test(kind)) return "Audio";
  if (kind.startsWith("media.")) return "Media work";
  if (/segments|watch/.test(kind)) return "Podcast ads";
  const words = kind.replace(/[._-]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "Job";
}

const TIER_WORDS: Record<string, string> = { standard: "Standard", boost: "Boost", max: "Max" };
/** The finer word after the label: the tier the job named ("Boost"), else the make job's level. Null when the job names none. Never read for an adult job. */
export function activityDetail(job: Pick<Job, "input">): string | null {
  const input = job.input as { tier?: unknown; level?: unknown } | null;
  const word = typeof input?.tier === "string" ? input.tier : typeof input?.level === "string" ? input.level : null;
  return word && word in TIER_WORDS ? TIER_WORDS[word]! : null;
}

/** "6 minutes", "40 seconds", "1 hour 20 minutes": a sentence part, not a clock. */
function spoken(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h} ${h === 1 ? "hour" : "hours"}${m ? ` ${m} minutes` : ""}`;
}

const WAITING = new Set(["queued"]);
const OPEN = new Set(["queued", "running", "waiting_for_you", "paused", "stalled"]);

/** The seconds left, from bytes and speed for a download, else from progress and the time it has worked; null when either is too thin to trust. */
export function etaSeconds(job: Pick<Job, "percent" | "completedBytes" | "totalBytes" | "bytesPerSecond">, elapsedS: number | null): number | null {
  if (job.totalBytes > 0 && (job.bytesPerSecond ?? 0) > 0) return Math.max(0, Math.round((job.totalBytes - job.completedBytes) / job.bytesPerSecond!));
  if (elapsedS !== null && job.percent >= ETA_MIN_PERCENT && job.percent < 100) return Math.max(0, Math.round((elapsedS * (100 - job.percent)) / job.percent));
  return null;
}

function itemOf(raw: Job, full: boolean, nowMs: number, pressure: string): { item: StackActivityItem; lane: "running" | "queued" | "recent" | null } {
  const job = jobView(raw, full);
  const hidden = job !== raw; // an adult job in the standard view: kind, state and percent only, so no detail and no app either
  const started = jobStartedAt(job.id);
  const open = OPEN.has(job.state);
  // A generator is "running" in the table from the moment it leaves the line, but until the governor admits it it only waits for memory.
  const waitingForMemory = job.state === "running" && started === null && /waiting/i.test(job.status ?? "");
  const lane = !open ? "recent" : WAITING.has(job.state) || waitingForMemory ? "queued" : "running";
  const elapsed = lane === "running" && started !== null ? Math.max(0, Math.round((nowMs - started) / 1000)) : lane === "recent" ? Math.max(0, Math.round((Date.parse(job.updatedAt) - Date.parse(job.createdAt)) / 1000)) : null;
  const input = job.input as { model?: unknown; component?: unknown } | null;
  const model = typeof input?.model === "string" ? input.model : typeof input?.component === "string" ? input.component : null;
  let reason: string | null = null;
  const ahead = job.position !== null && job.position !== undefined ? job.position - 1 : null;
  if (lane === "queued") {
    reason = waitingForMemory || pressure !== "normal" ? "Waiting for enough memory on this computer." : ahead && ahead > 0 ? `Waiting for ${ahead} ${ahead === 1 ? "job" : "jobs"} ahead of it.` : "Waiting for its turn.";
  } else if (job.state === "paused") reason = "Paused. Resume to continue.";
  else if (job.state === "stalled") reason = job.reason ?? job.status ?? "Trying again.";
  else if (job.state === "waiting_for_you") reason = job.reason ?? "Waiting for you.";
  const outcome = lane !== "recent" ? null : job.state === "done" ? (elapsed !== null && elapsed > 0 ? `Finished in ${spoken(elapsed)}.` : "Finished.") : job.state === "cancelled" ? "Stopped." : job.reason ?? "It did not finish.";
  return {
    lane,
    item: {
      id: job.id, kind: job.kind, label: activityLabel(job), detail: hidden ? null : activityDetail(job), source: hidden ? null : jobSource(job.id), role: job.role ?? null, model,
      state: job.state, percent: lane === "queued" ? null : Number.isFinite(job.percent) ? job.percent : null,
      started_at: lane === "queued" ? null : started !== null ? new Date(started).toISOString() : lane === "recent" ? job.createdAt : null,
      elapsed_s: elapsed, eta_s: lane === "running" ? etaSeconds(job, elapsed) : null,
      position: lane === "queued" ? job.position ?? null : null,
      waiting_reason: reason, can_pause: lane === "running" && isPausableJob(job.id) || job.state === "paused",
      can_cancel: open, outcome,
    },
  };
}

export function activityNow(full = false, nowMs = Date.now()): StackActivity {
  const jobs = listJobs();
  const governor = getGovernorStatus();
  const pressure = memoryLevel();
  const running: StackActivityItem[] = [];
  const queued: StackActivityItem[] = [];
  const recent: StackActivityItem[] = [];
  for (const raw of jobs) {
    const { item, lane } = itemOf(raw, full, nowMs, pressure);
    if (lane === "running") running.push(item); else if (lane === "queued") queued.push(item); else if (lane === "recent" && recent.length < RECENT_MAX) recent.push(item);
  }
  queued.sort((a, b) => (a.position ?? Infinity) - (b.position ?? Infinity));
  const healthItems = listHealth().filter((item) => item.severity !== "info");
  const engines = engineRows().filter((row) => row.pid !== null || row.memory_bytes > 0).map((row) => ({
    id: row.model_id ?? row.role, role: row.role,
    state: row.state === "loading" ? "loading" as const : row.memory_bytes > 0 || row.state === "running" ? "loaded" as const : "idle" as const,
    bytes: row.memory_bytes, job_id: running.find((item) => item.role === row.role)?.id ?? null,
  }));
  let hottest: number | null = null;
  try { for (const sensor of careOverview().sensors) if (sensor.kind === "temperature" && sensor.value !== null) hottest = Math.max(hottest ?? -Infinity, sensor.value); } catch { /* no sensors on this machine */ }
  return StackActivity.parse({
    sampled_at: new Date(nowMs).toISOString(), health: stackHealthWord(healthItems, pressure),
    running, queued, recent, engines,
    computer: { memory: { total_bytes: governor.totalMemoryBytes, free_bytes: governor.freeMemoryBytes, budget_bytes: governor.capBytes, pressure }, hottest_c: hottest },
    needs_attention: healthItems.length,
  });
}
