// The Stack builds its own machine images. Each image carries a label with the hash of the files it was built from; a missing or
// different hash means a build, in the background, one at a time. The files are embedded in the program, so a fresh install and the
// compiled binary build the same image as a checkout.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import type { ContainerRunner } from "@/lib/sandbox";
import sandboxFile from "../../sandbox/Containerfile" with { type: "text" };
import browserFile from "../../sandbox/Containerfile.browser" with { type: "text" };
import entryScript from "../../sandbox/sandbox-entry.sh" with { type: "text" };
import gateProbe from "../../sandbox/gate-probe.sh" with { type: "text" };

export const IMAGE_LABEL = "maipai.content";
const BUILD_TIMEOUT_MS = 30 * 60_000;
const RETRY_MS = 10 * 60_000;

export interface ImageSources { dockerfile: string; files: Record<string, string> }
/** Every file a Containerfile COPYs must be listed here; a test checks it. */
export const sandboxImageSources = (): ImageSources => ({ dockerfile: "Containerfile", files: { Containerfile: sandboxFile, "sandbox-entry.sh": entryScript, "gate-probe.sh": gateProbe } });
export const browserImageSources = (): ImageSources => ({ dockerfile: "Containerfile.browser", files: { "Containerfile.browser": browserFile, "sandbox-entry.sh": entryScript } });

export type ImageState = "current" | "stale" | "missing" | "unknown";
export interface SandboxImageOptions extends ImageSources { name: string; contextDir: string; now?: () => number }

/** One build at a time across every image: the builder machine is shared. */
let queue: Promise<void> = Promise.resolve();

export class SandboxImage {
  readonly hash: string;
  /** Why the last build failed; empty after a good one. */
  error = "";
  private job: Promise<void> | undefined;
  private failedAt = 0;
  private readonly now: () => number;

  constructor(private readonly run: ContainerRunner, private readonly opts: SandboxImageOptions) {
    this.now = opts.now ?? Date.now;
    const hash = createHash("sha256");
    for (const name of Object.keys(opts.files).sort()) hash.update(`${name}\0${opts.files[name]}\0`);
    this.hash = hash.digest("hex");
  }

  get building(): boolean { return this.job !== undefined; }

  /** Read only. "unknown" when the container system does not answer. */
  async inspect(): Promise<ImageState> {
    const listed = await this.run(["image", "list", "--format", "json"]);
    if (listed.code !== 0) return "unknown";
    let rows: unknown;
    try { rows = JSON.parse(listed.stdout); } catch { return "unknown"; }
    if (!Array.isArray(rows)) return "unknown";
    const row = (rows as Array<{ configuration?: { name?: unknown } }>).find((item) => { const name = item.configuration?.name; return typeof name === "string" && (name === this.opts.name || name.endsWith(`/${this.opts.name}`)); });
    if (!row) return "missing";
    return JSON.stringify(row).includes(`"${IMAGE_LABEL}":"${this.hash}"`) ? "current" : "stale";
  }

  /** Starts a build when the image is missing or old and returns at once with what it found. */
  async ensure(): Promise<ImageState> {
    const state = await this.inspect();
    if ((state === "missing" || state === "stale") && !this.job && !(this.failedAt && this.now() - this.failedAt < RETRY_MS)) {
      this.job = queue = queue.then(() => this.build()).finally(() => { this.job = undefined; });
    }
    return state;
  }

  /** Resolves when the build in progress, if any, has ended. */
  async settled(): Promise<void> { await this.job; }

  private async build(): Promise<void> {
    try {
      mkdirSync(this.opts.contextDir, { recursive: true });
      for (const [name, text] of Object.entries(this.opts.files)) writeFileSync(join(this.opts.contextDir, name), text);
      const built = await this.run(["build", "-t", this.opts.name, "-l", `${IMAGE_LABEL}=${this.hash}`, "-f", join(this.opts.contextDir, this.opts.dockerfile), this.opts.contextDir], { timeoutMs: BUILD_TIMEOUT_MS });
      if (built.code !== 0) throw new Error((built.stderr || built.stdout).trim().split("\n").slice(-3).join(" ").slice(0, 300) || "no output");
      this.error = ""; this.failedAt = 0;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      this.failedAt = this.now();
      console.error(`The image ${this.opts.name} could not be built: ${this.error}`);
    }
  }
}

/** Plain words for a build that is running or has failed; empty when there is nothing to say. */
export function imageNote(image: SandboxImage, state: ImageState): string {
  if (state === "current" || state === "unknown") return "";
  if (image.error && !image.building) return `The sandbox image could not be built (${image.error}). Check the network connection and the free disk space. Try again in ${RETRY_MS / 60_000} minutes.`;
  return state === "missing"
    ? "The sandbox image is being built, which can take several minutes. Wait, then try again."
    : "The sandbox image is out of date and is being rebuilt. Sessions opened before it finishes use the old one.";
}

/** Tests and build checks must never build a real image. */
export const autoBuildOff = (): boolean => process.env.NODE_ENV === "test" || process.env.STACK_SANDBOX_AUTOBUILD === "0";
