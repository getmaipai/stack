// PERCEPT-16: body keypoints for one picture with Apple's Vision framework.
// One JPEG in, the joints of every person found (named like left_shoulder),
// their posture and the picture size out, in memory only. A small Swift helper
// compiled once with swiftc does the finding: the picture goes to it over stdin
// and the answer comes back as JSON on stdout, so no picture is ever written to
// disk and nothing about the picture is logged. Log lines carry counts and
// milliseconds only.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { log } from "@/lib/log";
import { managedEnv } from "@/lib/uvEnvironment";
import { engineTagRoot } from "@/lib/store/layout";
import helperSource from "./pose.swift" with { type: "file" };

export const POSE_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const POSE_TIMEOUT_MS = 30_000;
const HELPER_VERSION = "1.0.0";
/** Joints whose confidence must reach this level before they count toward the posture. */
const MIN_JOINT_CONFIDENCE = 0.3;

export interface Joint { x: number; y: number; confidence: number }
export type Keypoints = Partial<Record<string, Joint>>;
export type Posture = "upright" | "lying" | "unknown";
export interface PersonPose { keypoints: Keypoints; posture: Posture }
export interface BodyKeypointsResult { people: PersonPose[]; cost: { ms: number } }

/** A refusal or failure with a stable code and the status the route returns; the message says what happened and what to do. */
export class PoseError extends Error {
    constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

const jpegLooksComplete = (jpeg: Uint8Array): boolean => jpeg.length >= 4 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[jpeg.length - 2] === 0xff && jpeg[jpeg.length - 1] === 0xd9;

function poseRoot(): string { return engineTagRoot("pose", HELPER_VERSION); }
function poseHelperPath(): string { return join(poseRoot(), "pose"); }

/** Compiles the Vision finder once into the engine folder, and again whenever the bundled source changes. Null when this computer cannot run it. */
async function ensureHelper(): Promise<string | null> {
    if (process.platform !== "darwin") return null;
    const swiftc = Bun.which("swiftc");
    if (!swiftc) return null;
    const root = poseRoot();
    mkdirSync(root, { recursive: true });
    const target = poseHelperPath();
    const source = join(root, "pose.swift");
    const bundled = await Bun.file(helperSource).text();
    let stale = !existsSync(target);
    if (!stale) {
        try { stale = readFileSync(source, "utf8") !== bundled; } catch { stale = true; }
    }
    if (!stale) return target;
    writeFileSync(source, bundled);
    const cache = join(root, "swift-cache");
    mkdirSync(cache, { recursive: true });
    const child = Bun.spawn([swiftc, "-O", source, "-o", target], { stdout: "pipe", stderr: "pipe", env: { ...managedEnv(), CLANG_MODULE_CACHE_PATH: cache } });
    const [code, err] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    if (code !== 0) {
        rmSync(target, { force: true });
        throw new PoseError("compile_failed", `The Vision body finder did not compile (exit ${code}): ${err.trim().split("\n").slice(-2).join(" | ")}. Install the Xcode command line tools with xcode-select --install, then try again.`, 503);
    }
    chmodSync(target, 0o755);
    return target;
}

/** The posture from the shoulder-midpoint to hip-midpoint direction. Coordinates are normalized, so the picture width and height turn them into comparable pixel distances. Unknown when a shoulder or a hip is missing or too faint. */
export function postureOf(keypoints: Keypoints, width = 1, height = 1): Posture {
    const solid = (joint: Joint | undefined): joint is Joint => !!joint && joint.confidence >= MIN_JOINT_CONFIDENCE;
    const shoulders = [keypoints.left_shoulder, keypoints.right_shoulder].filter(solid);
    const hips = [keypoints.left_hip, keypoints.right_hip].filter(solid);
    if (shoulders.length === 0 || hips.length === 0) return "unknown";
    const mid = (joints: Joint[]) => ({
        x: joints.reduce((sum, joint) => sum + joint.x, 0) / joints.length,
        y: joints.reduce((sum, joint) => sum + joint.y, 0) / joints.length,
    });
    const shoulderMid = mid(shoulders);
    const hipMid = mid(hips);
    // Pixel distances: normalized coordinates times the picture size.
    const dx = (hipMid.x - shoulderMid.x) * width;
    const dy = (hipMid.y - shoulderMid.y) * height;
    return Math.abs(dy) >= Math.abs(dx) ? "upright" : "lying";
}

class PoseService {
    private helper: string | null | undefined;

    /** Finds the body keypoints in one JPEG picture. `signal` aborts the request and kills the helper when the caller goes away. */
    async find(jpeg: Uint8Array, signal?: AbortSignal): Promise<BodyKeypointsResult> {
        if (jpeg.byteLength === 0) throw new PoseError("empty", "Send one complete JPEG picture.", 400);
        if (jpeg.byteLength > POSE_MAX_IMAGE_BYTES) throw new PoseError("too_large", "The picture must be 4 MB or smaller. Send a smaller JPEG.", 413);
        if (!jpegLooksComplete(jpeg)) throw new PoseError("not_jpeg", "That is not a complete JPEG. Send one JPEG picture that starts with FFD8 and ends with FFD9.", 415);
        if (this.helper === undefined) this.helper = await ensureHelper().catch((error) => { if (error instanceof PoseError) throw error; return null; });
        if (this.helper === null) throw new PoseError("unsupported", `Finding body keypoints needs macOS with the Xcode command line tools, and this computer is ${process.platform} ${process.arch}${Bun.which("swiftc") ? "" : " without swiftc"}. Run the Stack on a Mac and install the command line tools with xcode-select --install, then try again.`, 503);
        const started = Date.now();
        const child = Bun.spawn([this.helper], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        let onAbort: (() => void) | undefined;
        const abortKilled = new Promise<never>((_, reject) => {
            onAbort = () => { try { child.kill(); } catch { /* already gone */ } reject(new PoseError("cancelled", "Cancelled.", 499)); };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
        });
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } reject(new PoseError("timeout", "Finding body keypoints took longer than 30 seconds and was stopped. Try a smaller or simpler picture.", 500)); }, POSE_TIMEOUT_MS);
        });
        try {
            child.stdin.write(jpeg);
            child.stdin.end?.();
            const [code, out] = await Promise.race([Promise.all([child.exited, new Response(child.stdout).text()]), abortKilled, timedOut]);
            if (code !== 0) throw new PoseError("failed", `Vision could not find body keypoints in this picture: ${out.trim() || "the helper exited without an answer"}. Try another picture.`, 500);
            const parsed = JSON.parse(out.trim()) as { width?: number; height?: number; people?: Array<{ keypoints?: Keypoints }> };
            const width = parsed.width ?? 1;
            const height = parsed.height ?? 1;
            const result: BodyKeypointsResult = {
                people: (parsed.people ?? []).map(({ keypoints }) => ({ keypoints: keypoints ?? {}, posture: postureOf(keypoints ?? {}, width, height) })),
                cost: { ms: Date.now() - started },
            };
            log("pose: %d people in %d ms", result.people.length, result.cost.ms);
            return result;
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
            if (onAbort && signal) signal.removeEventListener("abort", onAbort);
        }
    }
}

export const poseService = new PoseService();

/** Finds the body keypoints and posture of every person in one JPEG picture, in memory only. */
export const bodyKeypoints = (jpeg: Uint8Array, signal?: AbortSignal): Promise<BodyKeypointsResult> => poseService.find(jpeg, signal);
