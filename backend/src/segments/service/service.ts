import { createHash } from "node:crypto";
import { resolve4, resolve6 } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { mkdirSync, writeFileSync, existsSync, realpathSync, unlinkSync, renameSync } from "@/lib/fs";
import { join, extname, basename } from "node:path";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { createHlcClock } from "@maipai/core/src/hlc";
import { db } from "@/db";
import { mediaSegments, learnedBumpers } from "@/db/schema";
import { dataDir } from "@/lib/paths";
import { sha256OfFile } from "@/lib/fileHash";
import { mediaDeps } from "@/media/jobs";
import { resolveReadable } from "@/media/paths";
import { probeFile } from "@/media/probe";
import { TRANSCRIPTION_JOB_KIND, TRANSCRIPTION_MAX_BYTES, TRANSCRIPTION_MAX_SECONDS, stashTranscription, unstashTranscription, transcriptionOutput, transcriptionFailure } from "@/speech/transcriptionJobs";
import { PODCAST_ADS_SOURCE } from "@/lib/jobSource";
import { cancelJob, getJob, registerJobRunner, submitJob, waitForJob, type Job, type JobProgress } from "@/lib/jobs";
import { alignClean } from "../align/align";
import { featuresFromFile, featuresFromSamples } from "../align/features";
import { detectFromTranscript } from "../detect/detect";
import { findHeuristicCandidates } from "../detect/heuristics";
import { sieveCandidates, type Candidate } from "../detect/candidates";
import { SPONSORSIEVE_COMPONENT, createSponsorSieve, sponsorSieveFilesIn, type SponsorSieve } from "../detect/sponsorSieveEngine";
import { applyDecisions, normalizeSegments } from "../core/validate";
import { guardSegments } from "../core/alignGuard";
import { snapAll } from "../core/boundarySnap";
import { MediaSegmentsSchema, type MediaSegment as MediaSegmentT, type MediaSegmentsRecord as MediaSegmentsRecordT } from "@maipai/spec/media/ts/segments";
import type { SegmentKindT } from "../core/types";
import { bumperCandidates, findDigitalSilences, type LearnedBumper } from "../bumper";
import { decodePcm16 } from "../bumper/decode";
import { egressFetch } from "@/egress/door";
import { loadForResolve } from "@/egress/store";
import { resolveEgress } from "@/egress/resolve";

/** How far an alignment edge may move to land on the digital silence that brackets an inserted break. */
export const ALIGN_SNAP_SEC = 10;
export const SEGMENTS_JOB_KIND = "media.segments";
export const SEGMENTS_PIPELINE_VERSION = "1";
export const SEGMENTS_MAX_FETCH_BYTES = TRANSCRIPTION_MAX_BYTES;
// TRANSCRIPT-HANDOFF-01: the words the engine heard stay in memory only (Rule 6a: no transcript on disk or in logs). The last few are kept for a while so Home, which owns the
// person's data, can take the transcript of an episode right after its analysis; a restart or the time limit drops them.
const TRANSCRIPT_KEEP = 8, TRANSCRIPT_TTL_MS = 2 * 60 * 60 * 1000;
const rememberedTranscripts = new Map<string, { at: number; segments: Array<{ start: number; end: number; text: string }> }>();
export function rememberTranscript(sha256: string, segments: ReadonlyArray<{ start: number; end: number; text: string }>): void {
  rememberedTranscripts.delete(sha256);
  rememberedTranscripts.set(sha256, { at: Date.now(), segments: segments.map((segment) => ({ start: segment.start, end: segment.end, text: segment.text })) });
  while (rememberedTranscripts.size > TRANSCRIPT_KEEP) rememberedTranscripts.delete(rememberedTranscripts.keys().next().value as string);
}
export function recallTranscript(sha256: string, now = Date.now()): Array<{ start: number; end: number; text: string }> | null {
  const held = rememberedTranscripts.get(sha256);
  if (!held) return null;
  if (now - held.at > TRANSCRIPT_TTL_MS) { rememberedTranscripts.delete(sha256); return null; }
  return held.segments;
}
export function __forgetTranscriptsForTests(): void { rememberedTranscripts.clear(); }

const SegmentRecord = MediaSegmentsSchema.extend({ cleanCopy: z.union([z.boolean(), z.literal("unknown")]).optional(), route: z.string().optional() });
const segmentsClock = createHlcClock("stacksegments");
let segmentsClockSeeded = false;
function nextSegmentsHlc(): string {
  if (!segmentsClockSeeded) {
    segmentsClockSeeded = true;
    for (const row of db.select({ recordJson: mediaSegments.recordJson }).from(mediaSegments).all()) {
      try { const hlc = (JSON.parse(row.recordJson) as { hlc?: unknown }).hlc; if (typeof hlc === "string") segmentsClock.seed(hlc); } catch {}
    }
  }
  return segmentsClock.next();
}
function readSegmentRecord(recordJson: string, rowCreatedAt: string): MediaSegmentsRecordT {
  const value = JSON.parse(recordJson) as Record<string, unknown>;
  return SegmentRecord.parse({ ...value, created_at: value.created_at ?? rowCreatedAt, hlc: value.hlc ?? nextSegmentsHlc(), provenance: value.provenance ?? "stack:media.segments" });
}
const Input = z.object({ url: z.string().url().optional(), path: z.string().min(1).optional(), referenceUrl: z.string().url().optional(), referencePath: z.string().min(1).optional(), showKey: z.string().min(1).max(256).optional(), kinds: z.array(z.enum(["ad", "sponsor", "selfpromo", "intro", "outro", "recap", "filler", "bumper"])).optional(), fetch: z.object({ userAgent: z.string().min(1).max(256).optional() }).default({}), egress: z.string().optional(), purpose: z.string().default("media.segments"), allowPrivate: z.boolean().default(false), keepCopy: z.boolean().default(true), expectedDurationSec: z.number().positive().optional() }).strict().refine(v => Boolean(v.url || v.path), "url or path is required").refine(v => !(v.url && v.path), "send url or path, not both").refine(v => !(v.referenceUrl && v.referencePath), "send referenceUrl or referencePath, not both");
export type SegmentsInput = z.infer<typeof Input>;
const PRIVATE_V4 = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^198\.18\./, /^198\.19\./, /^224\./, /^23[5-9]\./, /^24\d\./, /^25[0-5]\./];
function privateAddress(address: string): boolean {
  const normalized = address.toLowerCase().replace(/^::ffff:/, "");
  if (isIP(normalized) === 4) return PRIVATE_V4.some(re => re.test(normalized));
  if (isIP(normalized) !== 6) return true;
  return normalized === "::1" || normalized === "::" || /^(fc|fd|fe[89ab])/.test(normalized) || normalized.startsWith("2001:db8:");
}
async function assertPublicTarget(target: URL, allowPrivate: boolean): Promise<Array<{address:string;family:4|6}>> {
  if (target.protocol !== "https:" && target.protocol !== "http:") throw new Error("Only HTTP and HTTPS media links can be fetched.");
  if (target.username || target.password) throw new Error("This media address is not allowed.");
  if (!allowPrivate && target.port && !["80", "443"].includes(target.port)) throw new Error("This media address uses a port that is not allowed. Use standard HTTP or HTTPS.");
  const host = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const addresses = await resolveTarget(host);
  if (!addresses.length || (!allowPrivate && addresses.some(({ address }) => privateAddress(address)))) throw new Error("This media address is not allowed.");
  return addresses;
}
let resolveTarget: (host:string)=>Promise<Array<{address:string;family:4|6}>> = host => resolveHost(host);
let pinnedRequest: typeof requestPinned = requestPinned;
let fetchClock=Date.now;
/** A DNS lookup that always answers with the one pre-checked address. Node and Bun call it with `all: true` when autoSelectFamily is on and then expect an array, so both answer shapes are needed (a plain answer there fails with "Invalid IP address: undefined"). */
export function pinnedLookup(address:string){return (_hostname:string,options:unknown,cb:(err:Error|null,address:unknown,family?:number)=>void)=>{const family=isIP(address);if(options&&typeof options==="object"&&(options as {all?:boolean}).all)cb(null,[{address,family}]);else cb(null,address,family);};}
export function requestPinnedForTests(target:URL,address:string,agent:string,signal:AbortSignal){return requestPinned(target,address,agent,signal);}
async function resolveHost(host:string):Promise<Array<{address:string;family:4|6}>>{if(isIP(host))return [{address:host,family:isIP(host) as 4|6}];const settle=async(f:(h:string)=>Promise<string[]>)=>{try{return await f(host);}catch(e){const code=(e as {code?:string}).code;if(code==="ENODATA"||code==="ENOTFOUND")return [];throw e;}};const [a,b]=await Promise.all([settle(resolve4),settle(resolve6)]);return [...a.map(address=>({address,family:4 as const})),...b.map(address=>({address,family:6 as const}))];}
function requestPinned(target:URL,address:string,agent:string,signal:AbortSignal):Promise<{status:number;headers:Headers;body:ReadableStream<Uint8Array>|null}> {
  return new Promise((resolve,reject)=>{
    const secure=target.protocol==="https:", req=(secure?httpsRequest:httpRequest)(target,{headers:{"user-agent":agent,host:target.host},servername:secure?target.hostname:undefined,lookup:pinnedLookup(address) as never,signal},res=>{
      const headers=new Headers();for(const [k,v] of Object.entries(res.headers))if(v!==undefined)headers.set(k,Array.isArray(v)?v.join(", "):String(v));
      const body=new ReadableStream<Uint8Array>({start(controller){res.on("data",chunk=>controller.enqueue(new Uint8Array(chunk)));res.on("end",()=>controller.close());res.on("error",e=>controller.error(e));},cancel(){req.destroy();}});
      resolve({status:res.statusCode??0,headers,body});
    });req.on("error",reject);req.end();
  });
}
const ownFetch = async (url: string, agent = "MaiPai-Stack/1", signal: AbortSignal, allowPrivate = false, route: { egress?: string; purpose?: string } = {}): Promise<Uint8Array> => {
  let target = new URL(url);
  // The 30 s limit is for silence (no first byte, or a gap between chunks), not the whole download: a big episode on a slow link may take up to 30 min in total.
  const idle = new AbortController(); let idleTimer = setTimeout(() => idle.abort(), 30_000);
  const bump = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => idle.abort(), 30_000); };
  const combined = AbortSignal.any([signal, idle.signal]);
  const purpose = route.purpose ?? "media.segments";
  const resolved = resolveEgress({ call: route.egress, purpose, host: target.hostname, ...loadForResolve() });
  const readBody = async (response: { status: number; headers: Headers; body: ReadableStream<Uint8Array> | null }): Promise<Uint8Array> => {
    if (response.status<200||response.status>=300) throw new Error(`The media host returned HTTP ${response.status}.`);
    const len = Number(response.headers.get("content-length") ?? 0); if (len > SEGMENTS_MAX_FETCH_BYTES) throw new Error("The media file exceeds the 250 MB limit.");
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.toLowerCase(); if (type && !["audio/mpeg","audio/mp4","audio/aac","audio/wav","audio/x-wav","audio/flac","audio/ogg","audio/webm","application/octet-stream","video/mp4","video/webm","video/x-matroska"].includes(type)) throw new Error("The media host returned an unsupported content type. Use an audio or media file URL.");
    const reader = response.body?.getReader(); if (!reader) throw new Error("The media host returned an empty file.");
    const chunks: Uint8Array[] = []; let size = 0; const deadline = fetchClock() + 30 * 60_000;
    while (true) { if (fetchClock() > deadline) { await reader.cancel(); throw new Error("The media download took too long. Try a smaller or faster source."); } const {done,value} = await reader.read(); bump(); if (done) break; size += value.length; if (size > SEGMENTS_MAX_FETCH_BYTES) { await reader.cancel(); throw new Error("The media file exceeds the 250 MB limit."); } chunks.push(value); }
    const out = new Uint8Array(size); let offset = 0; for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; } return out;
  };
  try {
  if (resolved.route !== "direct") {
    const response = await egressFetch(purpose, url, { ...(route.egress === undefined ? {} : { egress: route.egress }), signal: combined, headers: { "user-agent": agent || "MaiPai-Stack/1" } });
    return await readBody(response);
  }
  for (let n = 0; n <= 5; n++) {
    const addresses=await assertPublicTarget(target,allowPrivate);
    const response = await pinnedRequest(target,addresses[0]!.address,agent||"MaiPai-Stack/1",combined);
    if ([301,302,303,307,308].includes(response.status)) { if (n === 5) throw new Error("The media link redirected too many times."); const location = response.headers.get("location"); if (!location) throw new Error("The media link returned an invalid redirect."); target = new URL(location, target); continue; }
    return await readBody(response);
  }
  throw new Error("The media link could not be fetched.");
  } finally { clearTimeout(idleTimer); }
};
export const FEED_MAX_BYTES = 5 * 1024 * 1024;
/** STACK-WATCH-01: fetches a podcast feed (text) under the same rules as the media fetch: every hop resolves to a public address that is pinned for the connection, no user info, standard ports, at most five redirects, a 30 s limit. The reply must be text or XML and at most 5 MB. */
export async function fetchFeedText(url: string, agent: string, signal: AbortSignal): Promise<string> {
  let target = new URL(url);
  const combined = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  for (let n = 0; n <= 5; n++) {
    const addresses = await assertPublicTarget(target, false).catch((error: unknown) => { if (error instanceof Error && /not allowed|can be fetched/.test(error.message)) throw new Error("This feed address is not allowed. It must be a public web address on the standard ports (80 or 443). Check the feed address."); throw error; });
    const response = await pinnedRequest(target, addresses[0]!.address, agent || "MaiPai-Stack/1", combined);
    if ([301, 302, 303, 307, 308].includes(response.status)) { if (n === 5) throw new Error("The feed address redirected too many times."); const location = response.headers.get("location"); if (!location) throw new Error("The feed address returned an invalid redirect."); target = new URL(location, target); continue; }
    if (response.status < 200 || response.status >= 300) throw new Error(`The feed host returned HTTP ${response.status}.`);
    if (Number(response.headers.get("content-length") ?? 0) > FEED_MAX_BYTES) throw new Error("The feed is larger than 5 MB.");
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (type && !(type.startsWith("text/") || type.endsWith("xml") || type === "application/octet-stream" || type === "binary/octet-stream")) throw new Error("The feed host returned something that is not a feed. Check the feed address.");
    const reader = response.body?.getReader(); if (!reader) throw new Error("The feed host returned an empty reply.");
    const chunks: Uint8Array[] = []; let size = 0;
    while (true) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > FEED_MAX_BYTES) { await reader.cancel(); throw new Error("The feed is larger than 5 MB."); } chunks.push(value); }
    return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
  }
  throw new Error("The feed could not be fetched.");
}
/** The stored copy of an analysed file, for streaming back to Home: the path only when the record exists and the file is inside the Stack's own media store. */
export function storedCopyPath(hash: string): string | null {
  const stored = sourcePathFor(hash); if (!stored) return null;
  try { const root = realpathSync(storeDir()), real = realpathSync(stored); return real.startsWith(root + "/") ? real : null; } catch { return null; }
}
export async function fetchSegmentBytesForTests(url: string, agent = "MaiPai-Stack/1", signal = new AbortController().signal, allowPrivate = false, route?: { egress?: string; purpose?: string }): Promise<Uint8Array> {
  return ownFetch(url, agent, signal, allowPrivate, route);
}
export function setSegmentNetworkForTests(next:{resolve?:(host:string)=>Promise<Array<{address:string;family:4|6}>>;request?:typeof requestPinned;now?:()=>number}):void{if(next.resolve)resolveTarget=next.resolve;if(next.request)pinnedRequest=next.request;if(next.now)fetchClock=next.now;}
export function resetSegmentNetworkForTests():void{resolveTarget=host=>resolveHost(host);pinnedRequest=requestPinned;fetchClock=Date.now;}
export interface SegmentDeps {
  fetch: (url: string, agent: string, signal: AbortSignal, allowPrivate?: boolean, route?: { egress?: string; purpose?: string }) => Promise<Uint8Array>;
  probe: typeof probeFile;
  transcribe: (path: string, bytes: Uint8Array, signal: AbortSignal, progress: JobProgress) => Promise<Awaited<ReturnType<typeof transcriptionOutput>>>;
  align: typeof alignClean;
  features: typeof featuresFromSamples;
  detect: typeof detectFromTranscript;
  /** Optional audio decoder for feature extraction; an injected implementation makes tests independent of engines. */
  decodeFeatures: (path: string, signal: AbortSignal) => Promise<unknown>;
  /** 16 kHz mono PCM for bumper analysis; injectable so tests need no ffmpeg. */
  decodePcm: (path: string, signal: AbortSignal) => Promise<Int16Array | Float32Array>;
  chat: (messages: Array<{ role: "system" | "user"; content: string }>, signal: AbortSignal) => Promise<string>;
  /** The installed SponsorSieve part, or null when it is not installed (the pipeline then keeps its rules and windowed-model pass). */
  sponsorSieve: () => Promise<SponsorSieve | null>;
}
const unavailable = async (): Promise<never> => { throw new Error("The media-segments audio feature adapter is unavailable."); };
type SegmentRunner = typeof mediaDeps.run;
let segmentRunner: SegmentRunner = (...args) => mediaDeps.run(...args);
let segmentFeatureDecoder: (path: string, signal: AbortSignal) => Promise<unknown> = async (path, signal) => {
  if (signal.aborted) throw new Error("Cancelled.");
  return featuresFromFile(path);
};
/** The model's reply text from an OpenAI-shaped chat body. The detector parses JSON out of this text; passing the whole body made it read the "choices" array as ads and find nothing. */
export function chatReplyText(body: unknown): string { const content = (body as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices?.[0]?.message?.content; if (typeof content === "string") return content; if (Array.isArray(content)) return content.map(p => (p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string") ? (p as { text: string }).text : "").join(""); return typeof body === "string" ? body : ""; }
/** The segments job reports 15 to 69 while listening: the transcription job's own 0 to 100 mapped into that band (a watch shows it as that step's percent). */
export function listenPercent(subPercent: number): number { return 15 + Math.round(Math.max(0, Math.min(100, subPercent)) * 0.54); }
let sieveKey = ""; let sieveEngine: SponsorSieve | null = null;
/** The SponsorSieve part when installed and whole, else null; never throws, because a missing part is the normal fallback. */
async function installedSponsorSieve(): Promise<SponsorSieve | null> {
  try {
    const { componentModel } = await import("@/lib/supervisor");
    const files = sponsorSieveFilesIn(componentModel("stt", SPONSORSIEVE_COMPONENT)?.modelPath);
    if (!files) return null;
    if (sieveKey !== files.model || !sieveEngine) { sieveEngine = createSponsorSieve(files); sieveKey = files.model; }
    return sieveEngine;
  } catch { return null; }
}
/** A candidate from the SponsorSieve step as a stored segment. Auto only when the step said so; the rest are held for a person. */
export function candidateSegment(c: Candidate, index: number): MediaSegmentT {
  const verified = c.verdict === "confirmed" || c.verdict === "trimmed";
  const sources: MediaSegmentT["sources"] = verified ? ["text-pattern", "llm"] : ["text-pattern"];
  const score = c.sieveScore ?? c.ruleScore ?? 0.5;
  const confidence = c.status === "auto" ? Math.min(0.98, Math.max(0.85, score)) : c.verdict === "not-ad" ? 0.55 : Math.min(0.79, 0.55 + 0.24 * Math.min(1, score));
  const label = ["sponsorsieve" + (c.sieveScore !== null ? ` ${c.sieveScore.toFixed(2)}` : ""), ...c.reasons.slice(0, 3), ...(c.silencePair ? ["silence at both edges"] : []), `checked: ${c.verdict}`].join(", ");
  return { id: `sieve-${index}`, kind: c.kind, startSec: c.startSec, endSec: c.endSec, confidence, source: "text-pattern", sources, status: c.status, label } as MediaSegmentT;
}
export const segmentDeps: SegmentDeps = {
  fetch: ownFetch, probe: probeFile,
  transcribe: async (path, bytes, signal, progress) => {
    const token = crypto.randomUUID(); stashTranscription(token, { source: bytes });
    const submitted = submitJob({ caller: "dev", source: PODCAST_ADS_SOURCE, kind: TRANSCRIPTION_JOB_KIND, role: "stt", input: { token } });
    if ("refused" in submitted) { unstashTranscription(token); throw new Error(submitted.reason); }
    const subId = submitted.job.id, onAbort = () => { cancelJob(subId); }; signal.addEventListener("abort", onAbort, { once: true }); if (signal.aborted) onAbort();
    // The listening step reports its own percent: relay it so a person (and a watch) sees the step move instead of a bar that never fills.
    const relay = setInterval(() => { const sub = getJob(submitted.job.id); if (sub && sub.state === "running") progress({ status: "transcribing audio", percent: listenPercent(sub.percent) }); }, 1000);
    let settled: Job | null = null;
    try { settled = await waitForJob(subId, 30 * 60_000); } finally { clearInterval(relay); signal.removeEventListener("abort", onAbort); if (settled?.state !== "done") { cancelJob(subId); unstashTranscription(token); } }
    if (!settled || settled.state !== "done") throw new Error(transcriptionFailure(submitted.job.id)?.message ?? settled?.reason ?? "STT transcription did not finish.");
    progress({ status: "transcription complete" }); return transcriptionOutput(settled.id);
  },
  align: alignClean, features: featuresFromSamples, detect: detectFromTranscript as SegmentDeps["detect"], decodeFeatures: (path, signal) => segmentFeatureDecoder(path, signal), decodePcm: (path, signal) => decodePcm16(path, { signal }),
  sponsorSieve: installedSponsorSieve,
  chat: async (messages, signal) => { const { requestRole } = await import("@/lib/supervisor"); const result = await requestRole("chat", "/v1/chat/completions", { model: "chat", messages, temperature: 0, max_tokens: 1200 }, signal); return chatReplyText(result.body); },
};
export function setSegmentDepsForTests(next: Partial<SegmentDeps> & { runner?: SegmentRunner; featureDecoder?: (path: string, signal: AbortSignal) => Promise<unknown> }): void { const { runner, featureDecoder, ...deps } = next; if (runner) segmentRunner = runner; if (featureDecoder) segmentFeatureDecoder = featureDecoder; Object.assign(segmentDeps, deps); }
export function validateSegmentPathForTests(path:string):string{return resolveReadable(path);}
export function resetSegmentDepsForTests(): void { resetSegmentNetworkForTests(); segmentRunner = (...args) => mediaDeps.run(...args); segmentFeatureDecoder = async (path, signal) => { if (signal.aborted) throw new Error("Cancelled."); return featuresFromFile(path); }; Object.assign(segmentDeps, { fetch: ownFetch, probe: probeFile, align: alignClean, features: featuresFromSamples, detect: detectFromTranscript as SegmentDeps["detect"], decodeFeatures: (path: string, signal: AbortSignal) => segmentFeatureDecoder(path, signal) , sponsorSieve: installedSponsorSieve }); }
function storeDir() { const dir = join(dataDir, "segments", "media"); mkdirSync(dir, {recursive:true,mode:0o700}); return dir; }
export const SEGMENTS_STORE_CAP_BYTES = 2 * SEGMENTS_MAX_FETCH_BYTES;
function enforceStoreCap(incoming: number, exclude?: string): void {
  const dir = storeDir(); let entries: Array<{path:string,size:number,mtime:number}> = [];
  try { entries = require("@/lib/fs").readdirSync(dir).map((n:string)=>{const p=join(dir,n),s=require("@/lib/fs").statSync(p);return {path:p,size:s.size,mtime:s.mtimeMs};}).filter((e:any)=>e.path!==exclude); } catch {}
  let total=entries.reduce((n,e)=>n+e.size,0); entries.sort((a,b)=>a.mtime-b.mtime);
  while(total+incoming>SEGMENTS_STORE_CAP_BYTES && entries.length){const e=entries.shift()!;require("@/lib/fs").unlinkSync(e.path);total-=e.size;}
  if(total+incoming>SEGMENTS_STORE_CAP_BYTES) throw new Error("The media cache is full. Remove old segment files and try again.");
}
export function getSegments(hash: string): MediaSegmentsRecordT | null { const row = db.select().from(mediaSegments).where(eq(mediaSegments.fileSha256, hash.toLowerCase())).get(); if (!row) return null; return readSegmentRecord(row.recordJson, row.createdAt); }
export function segmentMediaStoreDirForTests():string{return storeDir();}
export function enforceSegmentStoreCapForTests(incoming:number):void{enforceStoreCap(incoming);}
export function segmentStoredFileNameForTests(hash:string):string{if(!/^[a-f0-9]{64}$/.test(hash))throw new Error("Invalid media hash.");return join(storeDir(),`${hash}.audio`);}
export function deleteSegments(hash: string): boolean { const result = db.delete(mediaSegments).where(eq(mediaSegments.fileSha256, hash.toLowerCase())).run() as unknown as { changes: number }; return result.changes > 0; }
export function correctSegment(hash: string, id: string, status: "confirmed" | "rejected"): MediaSegmentsRecordT | null { const record = getSegments(hash); if (!record) return null; const index = record.segments.findIndex(s => s.id === id); if (index < 0) return null; record.segments[index] = { ...record.segments[index]!, status, source: "person", sources: [...new Set<MediaSegmentT["source"]>([...(record.segments[index]!.sources ?? []), "person"])] }; record.hlc = nextSegmentsHlc(); db.update(mediaSegments).set({ recordJson: JSON.stringify(record), updatedAt: new Date().toISOString() }).where(eq(mediaSegments.fileSha256, hash.toLowerCase())).run(); return record; }
async function bytesFromInput(input: SegmentsInput, signal: AbortSignal): Promise<{ bytes: Uint8Array; path: string; fileSha256: string }> {
  if (input.path) { const path = resolveReadable(input.path); const bytes = new Uint8Array(await Bun.file(path).arrayBuffer()); if (bytes.length > SEGMENTS_MAX_FETCH_BYTES) throw new Error("The media file exceeds the 250 MB limit."); return { bytes, path, fileSha256: await sha256OfFile(path) }; }
  if(signal.aborted)throw new Error("Cancelled.");const bytes = await segmentDeps.fetch(input.url!, input.fetch.userAgent ?? "MaiPai-Stack/1", signal, input.allowPrivate, { egress: input.egress, purpose: input.purpose });if(signal.aborted)throw new Error("Cancelled."); const fileSha256 = createHash("sha256").update(bytes).digest("hex"); const path = join(storeDir(), `${fileSha256}.audio`); if (!existsSync(path)) { enforceStoreCap(bytes.length);const partial=join(storeDir(),`.${fileSha256}.${crypto.randomUUID()}.partial`);try{writeFileSync(partial,bytes,{mode:0o600,flag:"wx"});if(signal.aborted)throw new Error("Cancelled.");try{renameSync(partial,path);}catch(e){if((e as NodeJS.ErrnoException).code!=="EEXIST"&&!existsSync(path))throw e;}}finally{try{unlinkSync(partial);}catch{}} } return { bytes, path, fileSha256 };
}
export async function runSegmentsForTests(job: Job, signal: AbortSignal, progress: JobProgress): Promise<MediaSegmentsRecordT> {
  const input = Input.parse(job.input ?? {}); if(signal.aborted)throw new Error("Cancelled."); progress({status:"fetching audio", percent:2}); const source = await bytesFromInput(input, signal);
  const cached = db.select().from(mediaSegments).where(and(eq(mediaSegments.fileSha256, source.fileSha256),eq(mediaSegments.pipelineVersion,SEGMENTS_PIPELINE_VERSION))).get(); if (cached) return readSegmentRecord(cached.recordJson, cached.createdAt);
  const mediaPath = source.path.startsWith(storeDir()) ? source.path : join(storeDir(), `${source.fileSha256}${extname(source.path) || ".audio"}`); if (mediaPath !== source.path && !existsSync(mediaPath)) { enforceStoreCap(source.bytes.length); writeFileSync(mediaPath, source.bytes, {mode:0o600}); }
  const tools = await Promise.all([mediaDeps.toolbox.path("ffprobe", status=>progress({status}),signal),mediaDeps.toolbox.path("ffmpeg", status=>progress({status}),signal)]);
  let probe;try{probe=await segmentDeps.probe(segmentRunner, tools[0]!, mediaPath, signal);}catch{if(signal.aborted)throw new Error("Cancelled.");throw new Error("The media file could not be read. Check that it is a supported audio or video file.");} if (!probe.has_audio || probe.duration_s === null) throw new Error("This file has no readable audio track."); if (probe.duration_s > TRANSCRIPTION_MAX_SECONDS) throw new Error("The audio is longer than 3 hours.");
  const cleanCopy = input.expectedDurationSec === undefined ? "unknown" : Math.abs(probe.duration_s-input.expectedDurationSec) <= 2 ? true : false;
  let alignment: MediaSegmentT[] = [];
  if (input.referencePath || input.referenceUrl) {
    const refBytes = input.referencePath ? new Uint8Array(await Bun.file(resolveReadable(input.referencePath)).arrayBuffer()) : await segmentDeps.fetch(input.referenceUrl!, input.fetch.userAgent ?? "MaiPai-Stack/1", signal, input.allowPrivate, { egress: input.egress, purpose: input.purpose });
    const refPath = join(storeDir(), `${createHash("sha256").update(refBytes).digest("hex")}.reference`); if (!existsSync(refPath)) writeFileSync(refPath,refBytes,{mode:0o600});
    const [ref, stitched] = await Promise.all([segmentDeps.decodeFeatures(refPath,signal),segmentDeps.decodeFeatures(mediaPath,signal)]);
    alignment = (segmentDeps.align(ref as never, stitched as never).inserted as Array<{startSec:number;endSec:number;confidence?:number}>).map((span,i)=>({id:`align-${i}`,kind:"ad",startSec:span.startSec,endSec:span.endSec,confidence:span.confidence ?? 0.9,source:"alignment",sources:["alignment"],status:"auto"}));
  }
  progress({status:"transcribing audio",percent:15}); const transcript = await segmentDeps.transcribe(mediaPath,source.bytes,signal,progress); if (!transcript) throw new Error("STT returned no transcript."); rememberTranscript(source.fileSha256, transcript.segments);
  const timed = transcript.segments.map(s=>({startSec:s.start,endSec:s.end,text:s.text})); const ruleHits = findHeuristicCandidates(timed); const heuristic = ruleHits.map((s,i)=>({id:`heuristic-${i}`,kind:"ad" as SegmentKindT,startSec:s.startSec,endSec:s.endSec,confidence:s.score,source:"text-pattern" as const,sources:["text-pattern" as const],status:"held" as const,label:s.reasons.join(", ")}));
  progress({status:"detecting segments",percent:70});
  // Stitched or baked-in audio has no clean copy to align against: when the SponsorSieve part is installed its spans plus the rule spans are the candidates, and the chat model only confirms or trims them.
  let pcmPromise: Promise<Int16Array | Float32Array> | null = null; const pcmOnce = () => (pcmPromise ??= segmentDeps.decodePcm(mediaPath, signal));
  let sieveSegments: MediaSegmentT[] | null = null;
  const sieve = alignment.length === 0 ? await segmentDeps.sponsorSieve() : null;
  if (sieve) {
    try {
      const spans = await sieve.spans(timed);
      let silences: Array<{startSec:number;endSec:number}> = []; try { silences = findDigitalSilences(await pcmOnce(), 16000); } catch { if (signal.aborted) throw new Error("Cancelled."); }
      progress({status:"checking candidate ads",percent:80});
      sieveSegments = (await sieveCandidates({ sieve: spans, rules: ruleHits, segments: timed, silences, durationSec: probe.duration_s!, llm: async messages => segmentDeps.chat(messages, signal) })).map(candidateSegment);
    } catch (error) { if (signal.aborted || /cancel/i.test(String((error as Error)?.message))) throw error; sieveSegments = null; }
  }
  const detected = sieveSegments ? [] : await segmentDeps.detect(timed,alignment.length>0?{}:{llm: async messages => segmentDeps.chat(messages,signal)});
  const llm = (Array.isArray(detected) ? detected : []).map((s:any,i:number)=>({id:`detected-${i}`,kind:(s.kind === "sponsor" || s.kind === "selfpromo" ? s.kind : "ad") as SegmentKindT,startSec:s.startSec,endSec:s.endSec,confidence:s.confidence,source:s.source === "text-pattern" || s.source === "text-pattern+llm" ? "text-pattern" as const : "llm" as const,sources:s.source === "text-pattern+llm" ? ["text-pattern" as const,"llm" as const] : [s.source === "text-pattern" ? "text-pattern" as const : "llm" as const],status:"held" as const,...(s.label?{label:s.label}:{})})) as MediaSegmentT[];
  let bumpers: MediaSegmentT[] = [];
  const showKey = input.showKey;
  const prior = showKey ? db.select().from(learnedBumpers).where(eq(learnedBumpers.showKey, showKey)).get() : undefined;
  const learned: LearnedBumper[] = prior ? JSON.parse(prior.fingerprintsJson) as LearnedBumper[] : [];
  try {
    const pcm = await pcmOnce();
    const silences = findDigitalSilences(pcm, 16000);
    const result = bumperCandidates(pcm, silences, learned, 16000);
    bumpers = result.segments;
    if (alignment.length) { const snapped = snapAll(alignment.map(a=>({startSec:a.startSec,endSec:a.endSec})), silences, ALIGN_SNAP_SEC, probe.duration_s); alignment = alignment.map((a,i)=>({...a,startSec:snapped[i]!.startSec,endSec:snapped[i]!.endSec})); }
    if (showKey && result.learnedBumper.length) {
      const merged = [...learned, ...result.learnedBumper].slice(-64);
      const now = new Date().toISOString();
      db.insert(learnedBumpers).values({showKey, fingerprintsJson:JSON.stringify(merged),updatedAt:now}).onConflictDoUpdate({target:learnedBumpers.showKey,set:{fingerprintsJson:JSON.stringify(merged),updatedAt:now}}).run();
    }
  } catch (error) { if (signal.aborted) throw new Error("Cancelled."); }
  const all: MediaSegmentT[] = guardSegments([...alignment,...(sieveSegments ?? [...heuristic,...llm])]).concat(bumpers);
  for (const bumper of bumpers) {
    const adjacent = all.filter(s => s.kind !== "bumper" && s.startSec <= bumper.endSec + 3 && s.endSec >= bumper.startSec - 3);
    for (const ad of adjacent) ad.groupId = bumper.groupId;
  }
  const segments = applyDecisions(normalizeSegments(all,probe.duration_s),probe.duration_s);
  const now = new Date().toISOString();
  const selected = input.path ? null : resolveEgress({ call: input.egress, purpose: input.purpose, host: new URL(input.url!).hostname, ...loadForResolve() }).route;
  const routeName = selected === null || selected === "direct" ? "direct" : selected.name;
  const record = SegmentRecord.parse({fileSha256:source.fileSha256,durationSec:probe.duration_s,segments,producedBy:{transcriptRevision:"stt-current",modelId:"chat-current",pipelineVersion:SEGMENTS_PIPELINE_VERSION,createdAt:now},created_at:now,hlc:nextSegmentsHlc(),provenance:"stack:media.segments",cleanCopy,route:routeName});
  const previous=getSegments(source.fileSha256); if(previous){for(const old of previous.segments){if(old.source==="person"||old.status==="confirmed"||old.status==="rejected"){const overlapping=record.segments.findIndex(s=>s.startSec<old.endSec&&s.endSec>old.startSec);if(overlapping>=0)record.segments.splice(overlapping,1);record.segments.push(old);}}record.segments.sort((a,b)=>a.startSec-b.startSec);}
  db.insert(mediaSegments).values({fileSha256:source.fileSha256,pipelineVersion:SEGMENTS_PIPELINE_VERSION,recordJson:JSON.stringify(record),sourcePath:mediaPath,createdAt:now,updatedAt:now}).onConflictDoUpdate({target:mediaSegments.fileSha256,set:{pipelineVersion:SEGMENTS_PIPELINE_VERSION,recordJson:JSON.stringify(record),sourcePath:mediaPath,updatedAt:now}}).run(); progress({status:"segments ready",percent:100}); return record;
}
const inFlightSegments=new Map<string,Promise<MediaSegmentsRecordT>>();
export async function runSegmentsSingleFlightForTests(job:Job,signal:AbortSignal,progress:JobProgress):Promise<MediaSegmentsRecordT>{const key=`${(job.input as any)?.fileSha256??JSON.stringify(job.input)}:${SEGMENTS_PIPELINE_VERSION}`;const running=inFlightSegments.get(key);if(running)return running;const work=runSegmentsForTests(job,signal,progress);inFlightSegments.set(key,work);try{return await work;}finally{if(inFlightSegments.get(key)===work)inFlightSegments.delete(key);}}
export function registerSegmentsJob(): void { registerJobRunner(SEGMENTS_JOB_KIND,runSegmentsSingleFlightForTests,{lane:{name:"idle",cap:64,deadlineMs:()=>30*60_000,precheck:(raw)=>{try{const i=Input.parse(raw);if(i.path)resolveReadable(i.path);if(i.referencePath)resolveReadable(i.referencePath);return null;}catch(e){return {reason:e instanceof Error?e.message:"Invalid media segments input",code:"bad_input",status:422};}}}}); }
export function sourcePathFor(hash:string): string | null { return db.select({sourcePath:mediaSegments.sourcePath}).from(mediaSegments).where(eq(mediaSegments.fileSha256,hash.toLowerCase())).get()?.sourcePath ?? null; }
export function updateRecord(record:MediaSegmentsRecordT):void { db.update(mediaSegments).set({recordJson:JSON.stringify(record),updatedAt:new Date().toISOString()}).where(eq(mediaSegments.fileSha256,record.fileSha256)).run(); }
