import { mkdirSync, readFileSync, rmSync, statSync } from "@/lib/fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { dataDir } from "@/lib/paths";
import { defaultToolbox } from "@/media/tools";
import { idleArgv, spawnRunner, type Runner } from "@/media/run";
import { settingValues } from "@/settings";
import { getSession, type RelaySession, type Track } from "./relay";

const SEGMENT = 4, LIMIT = 2, PER_CALLER = 1, LOOKAHEAD = 12, WAIT = 45_000, IDLE = 90_000;
type Child = { pid?: number; kill(signal?: number | string): void; exited: Promise<number>; stdout?: ReadableStream<Uint8Array>; stderr?: ReadableStream<Uint8Array> };
export type HevcDeps = { toolPath?: (stage: (s: string) => void) => Promise<string>; run?: Runner; spawn?: (argv: string[], cwd: string) => Child; encoder?: () => Promise<string | null>; origin?: () => string; now?: () => number };
type Plan = { id: string; caller: string; source: string; audio: string; dir: string; duration: number; height: number; ffmpeg: string; encoder: string; runHead: number; process?: Child; transition: Promise<void>; reserved: boolean; touched: number; idleTimer?: ReturnType<typeof setTimeout>; dropped: boolean; inflight: Map<number, Promise<void>> };
const plans = new Map<string, Plan>();
const now = (d?: HevcDeps) => (d?.now ?? Date.now)();
const root = () => join(dataDir, "youtube", "hevc");
function drop(p: Plan) { if (p.dropped) return; p.dropped = true; if(p.idleTimer)clearTimeout(p.idleTimer); try { p.process?.kill("SIGTERM"); } catch {} plans.delete(p.id); rmSync(p.dir, { recursive: true, force: true }); }
function touch(p:Plan,d?:HevcDeps){p.touched=now(d);if(p.idleTimer)clearTimeout(p.idleTimer);p.idleTimer=setTimeout(()=>{if(now(d)-p.touched>=IDLE)drop(p);else touch(p,d);},IDLE);(p.idleTimer as any).unref?.();}
function reap(d?: HevcDeps) { for (const p of plans.values()) if (now(d) - p.touched >= IDLE) drop(p); }
export function resetHevcForTests() { for (const p of [...plans.values()]) drop(p); }
export function hevcPlaylist(id: string, duration: number) { const count = Math.ceil(duration / SEGMENT); return `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI="${id}/init.mp4"\n${Array.from({ length: count }, (_, i) => `#EXTINF:${Math.min(SEGMENT, duration - i * SEGMENT).toFixed(3)},\n${id}/${i}.m4s`).join("\n")}\n#EXT-X-ENDLIST\n`; }
function choose(session: RelaySession, height: number): { video: [string, Track]; audio: [string, Track] } | null {
  const videos = [...session.tracks.entries()].filter(([, t]) => t.info.mimeType.startsWith("video/") && (t.info.height ?? 0) > 1080 && (t.info.height ?? 0) <= height).sort((a,b) => (b[1].info.height ?? 0)-(a[1].info.height ?? 0) || (b[1].info.bitrate ?? 0)-(a[1].info.bitrate ?? 0));
  const audios = [...session.tracks.entries()].filter(([,t]) => t.info.mimeType.startsWith("audio/") && /mp4a/.test(t.info.codecs)).sort((a,b) => Number(!!b[1].info.audioTrack?.audioIsDefault)-Number(!!a[1].info.audioTrack?.audioIsDefault) || (b[1].info.bitrate ?? 0)-(a[1].info.bitrate ?? 0));
  return videos[0] && audios[0] ? { video: videos[0], audio: audios[0] } : null;
}
async function defaultEncoder(d: HevcDeps, ffmpeg: string): Promise<string | null> {
  if (d.encoder) return d.encoder();
  const result = await (d.run ?? spawnRunner)([ffmpeg, "-hide_banner", "-encoders"]);
  const name = process.platform === "darwin" ? "hevc_videotoolbox" : process.platform === "linux" ? "hevc_nvenc" : "";
  return name && result.code === 0 && new RegExp(`\\b${name}\\b`).test(result.stdout + result.stderr) ? name : null;
}
function defaultSpawn(argv: string[], cwd: string): Child { return Bun.spawn(argv, { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "", NO_PROXY: "*", no_proxy: "*" } }) as unknown as Child; }
function ffmpegArgv(p: Plan, index: number) {
  const start = index * SEGMENT, enc = p.encoder;
  return idleArgv([p.ffmpeg, "-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-ss", String(start), "-i", p.source, "-ss", String(start), "-i", p.audio, "-map", "0:v:0", "-map", "1:a:0", "-c:v", enc, ...(enc === "hevc_nvenc" ? ["-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "20", "-b:v", "0", "-maxrate", p.height >= 2160 ? "40M" : "24M", "-bufsize", p.height >= 2160 ? "80M" : "48M", "-spatial-aq", "1"] : ["-q:v", "65"]), "-profile:v", "main", "-pix_fmt", "yuv420p", "-tag:v", "hvc1", "-force_key_frames", `expr:gte(t,${start}+n_forced*4)`, "-c:a", "copy", "-copyts", "-avoid_negative_ts", "disabled", "-f", "hls", "-hls_time", "4", "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4", "-hls_segment_filename", "seg%d.m4s", "-hls_flags", "temp_file+independent_segments", "-start_number", String(index), "-hls_list_size", "0", "ff.m3u8"]);
}
async function start(p: Plan, index: number, d: HevcDeps) {
  const same = p.inflight.get(index); if (same) return same;
  if (!p.reserved) {
    if ([...plans.values()].filter(q => q.reserved).length >= LIMIT || [...plans.values()].some(q => q !== p && q.caller === p.caller && q.reserved)) throw Object.assign(new Error("Both HEVC transcode slots are busy. Wait for another rendition to finish, then retry this segment."), { code: "busy", status: 429 });
    p.reserved = true;
  }
  p.runHead = index;
  const work = (async () => {
    const prior = p.transition;
    let release!: () => void;
    p.transition = new Promise<void>(resolve => { release = resolve; });
    await prior;
    try {
      if (p.dropped) return;
      const old = p.process; p.process = undefined;
      if (old) { try { old.kill("SIGTERM"); } catch {} await old.exited.catch(() => -1); }
      if (p.dropped) return;
      touch(p,d);
      const child = (d.spawn ?? defaultSpawn)(ffmpegArgv(p, index), p.dir); p.process = child;
      void child.exited.then(code => { if (p.process === child) { p.process = undefined; if (code === 0) p.reserved = false; else drop(p); } }).catch(() => { if (p.process === child) drop(p); });
    } finally { release(); }
  })().finally(() => p.inflight.delete(index));
  p.inflight.set(index, work); return work;
}
export async function createHevc(input: { sessionId: string; caller: string; height: 1440 | 2160 }, d: HevcDeps = {}) {
  reap(d); const sourceSession = getSession(input.sessionId); if (!sourceSession) throw Object.assign(new Error("That relay session expired. Create a new relay session."), { code: "not_found", status: 404 });
  const selected = choose(sourceSession, input.height); if (!selected || !sourceSession.duration || sourceSession.duration <= 0) throw Object.assign(new Error("This relay has no video above 1080p at or below the requested height, or has no finite duration. Choose a supported relay."), { code: "no_hevc", status: 404 });
  if ([...plans.values()].filter(p=>p.reserved).length >= LIMIT || [...plans.values()].some(p => p.caller === input.caller && p.reserved)) throw Object.assign(new Error("The HEVC transcode limit is full. Stop another session or wait for its idle timeout."), { code: "busy", status: 429 });
  // Reserve synchronously before any filesystem, tool or encoder await.
  const id = randomUUID(), dir = join(root(), id); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p: Plan = { id, caller: input.caller, source: "", audio: "", dir, duration: sourceSession.duration, height: input.height, ffmpeg: "", encoder: "", runHead: 0, transition: Promise.resolve(), reserved: true, touched: now(d), dropped: false, inflight: new Map() }; plans.set(id, p);
  try {
    const port = Number(process.env.PORT ?? settingValues()["stack.runtime.port"] ?? 8770), origin = d.origin?.() ?? `http://127.0.0.1:${port}/stack/v1/youtube`;
    p.source = `${origin}/sessions/${encodeURIComponent(input.sessionId)}/tracks/${encodeURIComponent(selected.video[0])}`;
    p.audio = `${origin}/sessions/${encodeURIComponent(input.sessionId)}/tracks/${encodeURIComponent(selected.audio[0])}`;
    p.ffmpeg = await (d.toolPath ?? (async stage => defaultToolbox.path("ffmpeg", stage))) (() => {});
    p.encoder = (await defaultEncoder(d, p.ffmpeg)) ?? "";
    if (!p.encoder) throw Object.assign(new Error("This computer has no supported hardware HEVC encoder. Install or enable VideoToolbox on macOS or NVIDIA NVENC on Linux."), { code: "no_hevc", status: 404 });
    touch(p,d); return { id, playlist: `/stack/v1/youtube/hevc/${id}/index.m3u8`, duration: p.duration, height: p.height };
  } catch (e) { drop(p); throw e; }
}
export async function readHevc(id: string, file: string, d: HevcDeps = {}): Promise<{ body: string | Uint8Array; contentType: string; status?: number } | null> {
  reap(d); const p = plans.get(id); if (!p || p.dropped) return null; touch(p,d);
  if (file === "index.m3u8") return { body: hevcPlaylist(id, p.duration), contentType: "application/vnd.apple.mpegurl" };
  if (file === "init.mp4") {
    if (!p.process) await start(p, p.runHead, d);
    const init = join(p.dir, "init.mp4"); for (let i=0;i<1800 && !p.dropped;i++) { try { if (statSync(init).size > 0) return { body: readFileSync(init), contentType: "video/mp4" }; } catch {} await Bun.sleep(25); }
    return null;
  }
  const match = /^(\d+)\.m4s$/.exec(file); if (!match) return null; const index = Number(match[1]); if (index >= Math.ceil(p.duration / SEGMENT)) return null;
  const path = join(p.dir, `seg${index}.m4s`);
  try { const bytes = readFileSync(path); touch(p,d); return { body: bytes, contentType: "video/iso.segment" }; } catch {}
  if (index >= p.runHead && index <= p.runHead + LOOKAHEAD) {
    if (!p.process) await start(p, p.runHead, d); const until = now(d) + WAIT;
    while (now(d) < until && !p.dropped) { try { const bytes = readFileSync(path); touch(p,d); return { body: bytes, contentType: "video/iso.segment" }; } catch {} await Bun.sleep(25); }
  } else await start(p, index, d);
  const until = now(d) + WAIT;
  while (now(d) < until && !p.dropped) { try { const bytes = readFileSync(path); touch(p,d); return { body: bytes, contentType: "video/iso.segment" }; } catch {} await Bun.sleep(25); }
  return null;
}
export function deleteHevc(id: string) { const p = plans.get(id); if (!p) return false; drop(p); return true; }
