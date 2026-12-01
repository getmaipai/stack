// DOWNLOADS-01. Turns the Stack's job list into the rows the shared Downloads panel shows: only downloads (model, engine, part, style-free), only
// ones still open. Pure, so it is tested without a server.
import type { StackDownload } from "@maipai/ui/src/stack/StackClient";

export interface JobRow { id: string; kind: string; state: string; percent: number; completedBytes: number; totalBytes: number; bytesPerSecond?: number; status: string; items?: { label: string }[]; input: Record<string, unknown> | null }

const DOWNLOAD_KINDS = new Set(["model.install", "engine.install", "engine.stage", "component.install", "part.update", "image.install"]);
const OPEN = new Set(["queued", "running", "stalled", "paused"]);

function labelOf(job: JobRow): string {
  const first = job.items?.[0]?.label;
  if (first) return job.items!.length > 1 ? `${first} +${job.items!.length - 1}` : first;
  const name = job.input?.engine ?? job.input?.model ?? job.input?.component;
  return typeof name === "string" && name ? name : job.kind;
}

export function downloadsFromJobs(jobs: readonly JobRow[]): StackDownload[] {
  return jobs.filter((j) => DOWNLOAD_KINDS.has(j.kind) && OPEN.has(j.state)).map((j) => ({
    id: j.id,
    label: labelOf(j),
    state: j.state as StackDownload["state"],
    percent: j.percent,
    completedBytes: j.completedBytes,
    totalBytes: j.totalBytes,
    bytesPerSecond: j.state === "running" && j.bytesPerSecond ? j.bytesPerSecond : null,
    status: j.status,
    canPause: j.kind === "model.install",
  }));
}
