// PERCEPT-11: reading the text in one picture with Apple's Vision framework.
// One JPEG in, the recognized lines, their boxes and a language out, in memory
// only. A small Swift helper compiled once with swiftc does the reading: the
// picture goes to it over stdin and the answer comes back as JSON on stdout, so
// no picture is ever written to disk and no read text is logged. Log lines
// carry counts and milliseconds only.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { log } from "@/lib/log";
import { managedEnv } from "@/lib/uvEnvironment";
import { engineTagRoot } from "@/lib/store/layout";
import helperSource from "./read_text.swift" with { type: "file" };

export const READ_TEXT_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const READ_TEXT_TIMEOUT_MS = 30_000;
const HELPER_VERSION = "1.0.0";

export type ReadTextLanguage = "en" | "es" | "pt-BR" | "und";
export interface ReadTextLine { text: string; box: [number, number, number, number]; confidence: number }
export interface ReadTextResult { lines: ReadTextLine[]; language: ReadTextLanguage; cost: { ms: number } }

/** A refusal or failure with a stable code and the status the route returns; the message says what happened and what to do. */
export class ReadTextError extends Error {
    constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

const jpegLooksComplete = (jpeg: Uint8Array): boolean => jpeg.length >= 4 && jpeg[0] === 0xff && jpeg[1] === 0xd8 && jpeg[jpeg.length - 2] === 0xff && jpeg[jpeg.length - 1] === 0xd9;

function readTextRoot(): string { return engineTagRoot("read-text", HELPER_VERSION); }
function readTextHelperPath(): string { return join(readTextRoot(), "read_text"); }

/** Compiles the Vision reader once into the engine folder, and again whenever the bundled source changes. Null when this computer cannot run it. */
async function ensureHelper(): Promise<string | null> {
    if (process.platform !== "darwin") return null;
    const swiftc = Bun.which("swiftc");
    if (!swiftc) return null;
    const root = readTextRoot();
    mkdirSync(root, { recursive: true });
    const target = readTextHelperPath();
    const source = join(root, "read_text.swift");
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
        throw new ReadTextError("compile_failed", `The Vision reader did not compile (exit ${code}): ${err.trim().split("\n").slice(-2).join(" | ")}. Install the Xcode command line tools with xcode-select --install, then try again.`, 503);
    }
    chmodSync(target, 0o755);
    return target;
}

export class ReadTextService {
    private helper: string | null | undefined;

    /** Reads the text in one JPEG picture. `signal` aborts the request and kills the helper when the caller goes away. */
    async read(jpeg: Uint8Array, signal?: AbortSignal): Promise<ReadTextResult> {
        if (jpeg.byteLength > READ_TEXT_MAX_IMAGE_BYTES) throw new ReadTextError("too_large", "The picture must be 4 MB or smaller. Send a smaller JPEG.", 413);
        if (!jpegLooksComplete(jpeg)) throw new ReadTextError("not_jpeg", "That is not a complete JPEG. Send one JPEG picture that starts with FFD8 and ends with FFD9.", 415);
        if (this.helper === undefined) this.helper = await ensureHelper().catch((error) => { if (error instanceof ReadTextError) throw error; return null; });
        if (this.helper === null) throw new ReadTextError("unsupported", `Reading text needs macOS with the Xcode command line tools, and this computer is ${process.platform} ${process.arch}${Bun.which("swiftc") ? "" : " without swiftc"}. Run the Stack on a Mac and install the command line tools with xcode-select --install, then try again.`, 503);
        const started = Date.now();
        const child = Bun.spawn([this.helper], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        let onAbort: (() => void) | undefined;
        const abortKilled = new Promise<never>((_, reject) => {
            onAbort = () => { try { child.kill(); } catch { /* already gone */ } reject(new ReadTextError("cancelled", "Cancelled.", 499)); };
            if (signal?.aborted) onAbort();
            else signal?.addEventListener("abort", onAbort, { once: true });
        });
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } reject(new ReadTextError("timeout", "Reading the picture took longer than 30 seconds and was stopped. Try a smaller or simpler picture.", 500)); }, READ_TEXT_TIMEOUT_MS);
        });
        try {
            child.stdin.write(jpeg);
            child.stdin.end?.();
            const [code, out] = await Promise.race([Promise.all([child.exited, new Response(child.stdout).text()]), abortKilled, timedOut]);
            if (code !== 0) throw new ReadTextError("failed", `Vision could not read this picture: ${out.trim() || "the helper exited without an answer"}. Try another picture.`, 500);
            const parsed = JSON.parse(out.trim()) as { lines?: ReadTextLine[]; language?: ReadTextLanguage };
            const result: ReadTextResult = { lines: parsed.lines ?? [], language: parsed.language ?? "und", cost: { ms: Date.now() - started } };
            log("read text: %d lines in %d ms", result.lines.length, result.cost.ms);
            return result;
        } finally {
            if (timeoutId) clearTimeout(timeoutId);
            if (onAbort && signal) signal.removeEventListener("abort", onAbort);
        }
    }
}

export const readTextService = new ReadTextService();