import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "@/lib/fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { dataDir } from "@/lib/paths";
import { createStackYouTubeReader } from "./stackReader";
import { defaultToolbox } from "@/media/tools";
import { startRelay, issueRelayToken } from "@/egress/relay";
import { serviceWall } from "@/egress/serviceWall/wall";
import { idleArgv, spawnRunner } from "@/media/run";
import { TreeSnapshot, signalAll } from "@/lib/processTree";
import { loadForResolve } from "@/egress/store";
import { DIRECT } from "@/egress/types";

type State = "recording" | "stopping" | "finished" | "discarded" | "failed";
type Child = { pid?: number; kill(signal?: number | string): void; exited: Promise<number>; stderr?: ReadableStream<Uint8Array> };
export type LiveDeps = { reader?: typeof createStackYouTubeReader; toolPath?: (tool: "ffmpeg" | "yt-dlp") => Promise<string>; nodePath?: () => Promise<string>; spawn?: (argv: string[], env: Record<string,string>) => Child; remux?: (ffmpeg:string,source:string,destination:string,audio?:string)=>Promise<boolean>; startRelay?: typeof startRelay; issueToken?: typeof issueRelayToken; now?: () => number; stopWaitMs?: number };
type Recording = { id: string; caller: string; video: string; state: State; started: number; bytes: number; file: string; ffmpeg?: string; child?: Child; token?: ReturnType<typeof issueRelayToken>; timer?: ReturnType<typeof setTimeout>; error?: string; route: string };
const records = new Map<string, Recording>(); const now = (d?: LiveDeps) => (d?.now ?? Date.now)(); const dir = () => join(dataDir, "youtube", "recordings");
const failure = (code: string, message: string, status = 422) => Object.assign(new Error(message), { code, status });
function defaultSpawn(argv: string[], env: Record<string,string>): Child { const child=Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: { ...process.env, ...env } }); const tree=new TreeSnapshot(child.pid??-1);tree.refresh();return {pid:child.pid,exited:child.exited,stderr:child.stderr as unknown as ReadableStream<Uint8Array>,kill(signal){tree.refresh();signalAll(tree.alive(),signal as NodeJS.Signals);}}; }
async function defaultRemux(ffmpeg:string,source:string,destination:string,audio?:string):Promise<boolean>{const result=await spawnRunner(idleArgv([ffmpeg,"-hide_banner","-loglevel","error","-nostdin","-y","-i",source,...(audio?["-i",audio]:[]),"-map","0:v:0",...(audio?["-map","1:a:0"]:["-map","0:a?"]),"-c","copy","-movflags","+faststart",destination]));return result.code===0;}
function block(stderr: string) { if (/http error 429|too many requests/i.test(stderr)) return "http_429" as const; if (/captcha|not a bot|bot check/i.test(stderr)) return "bot_check" as const; if (/sign in to confirm|login required|please sign in/i.test(stderr)) return "sign_in_wall" as const; return null; }
async function stderrText(child: Child) { if (!child.stderr) return ""; let text=""; try { for await (const c of child.stderr as unknown as AsyncIterable<Uint8Array>) text=(text+new TextDecoder().decode(c)).slice(-65536); } catch {} return text; }
export function resetLiveForTests() { for (const r of records.values()) { r.token?.revoke(); try { r.child?.kill("SIGKILL"); } catch {} } records.clear(); }
export async function startRecording(input: { video: string; audience: "adult"|"child"; max_height: number; caller: string; egress?: string }, d: LiveDeps = {}) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(input.video)) throw failure("bad_video", "Send an 11 character video id.", 400);
  if (!input.caller || input.caller.length > 128) throw failure("bad_caller", "Caller must be 1 to 128 characters.", 400);
  if (!Number.isInteger(input.max_height) || input.max_height < 360 || input.max_height > 2160) throw failure("bad_height", "Maximum height must be a whole number from 360 through 2160.", 400);
  if ([...records.values()].filter(r => ["recording","stopping"].includes(r.state)).length >= 2) throw failure("busy", "Two recordings are already active. Stop one or wait for it to finish.", 429);
  const id = randomUUID(), outputDir = dir(); mkdirSync(outputDir, { recursive: true, mode: 0o700 }); const file = join(outputDir, `${id}.mp4`);
  const r: Recording = { id, caller: input.caller, video: input.video, state: "recording", started: now(d), bytes: 0, file, route: "direct" };
  records.set(id, r);
  try {
    const reader = (d.reader ?? createStackYouTubeReader)({ egress: input.egress, background: false });
    const checked = await reader.video(input.video, { audience: input.audience });
    if (checked.live !== true) throw failure("not_live", "This video is not live. Choose a currently live video.");
    const usedRoute = reader.route;
    r.route = usedRoute === DIRECT ? DIRECT : (loadForResolve().routes.find((route) => route.name === usedRoute || route.id === usedRoute)?.id ?? usedRoute);
    const [yt, node, ff] = await Promise.all([d.toolPath ? d.toolPath("yt-dlp") : defaultToolbox.path("yt-dlp", () => {}), d.nodePath ? d.nodePath() : defaultToolbox.path("node-runtime", () => {}), d.toolPath ? d.toolPath("ffmpeg") : defaultToolbox.path("ffmpeg", () => {})]); r.ffmpeg=ff;
    await (d.startRelay ?? startRelay)(); r.token = (d.issueToken ?? issueRelayToken)({ purpose: "youtube", egress: reader.route, background: false });
    const cap = input.max_height;
    const format = `best[height<=${cap}]/bestvideo[height<=${cap}]+bestaudio`;
    const argv = [yt, "--ignore-config", "--js-runtimes", `node:${node}`, "--live-from-start", "--wait-for-video", "30", "--hls-use-mpegts", "-f", format, "--merge-output-format", "mp4", "--ffmpeg-location", ff, "--no-part", "-o", file, "--", `https://www.youtube.com/watch?v=${input.video}`];
    const proxyEnv = { HTTP_PROXY: r.token.proxyUrl, HTTPS_PROXY: r.token.proxyUrl, http_proxy: r.token.proxyUrl, https_proxy: r.token.proxyUrl, ALL_PROXY: r.token.proxyUrl, all_proxy: r.token.proxyUrl, NO_PROXY: "", no_proxy: "" };
    const child = (d.spawn ?? defaultSpawn)(idleArgv([...argv.slice(0,-2), "--proxy", r.token.proxyUrl, ...argv.slice(-2)]), proxyEnv); r.child = child;
    void (async () => { const err = await stderrText(child); const covered = r.token?.covered() ?? []; const code = await child.exited.catch(() => -1); r.token?.revoke(); r.token = undefined; try { r.bytes = statSync(file).size; } catch { r.bytes = 0; }
      const files = (() => { try { return readdirSync(outputDir).filter(name => name.startsWith(id)).map(name => join(outputDir,name)); } catch { return []; } })();
      const split = files.filter(path => new RegExp(`^${id}\\.f[^.]+\\.`).test(path.split("/").pop() ?? ""));
      const videoPart = split.find(path => /\.(?:mp4|mkv|webm|ts|m4v)$/i.test(path) && !/audio/i.test(path));
      const audioPart = split.find(path => /audio/i.test(path) || /\.f[^.]+\.m4a$/i.test(path));
      if (r.bytes > 0 && r.ffmpeg) { try { const head = readFileSync(file).subarray(0,1); if(head[0]===0x47) { const temp=`${file}.remux.mp4`; if(await (d.remux??defaultRemux)(r.ffmpeg,file,temp)) { renameSync(temp,file); r.bytes=statSync(file).size; } else rmSync(temp,{force:true}); } } catch {} }
      if (videoPart && audioPart && r.ffmpeg) { const temp=`${file}.mux.mp4`; try { if(await (d.remux??defaultRemux)(r.ffmpeg,videoPart,temp,audioPart) && statSync(temp).size>0) { renameSync(temp,file); r.bytes=statSync(file).size; } else rmSync(temp,{force:true}); } catch { rmSync(temp,{force:true}); } }
      if (r.bytes === 0 && now(d)-r.started > 15_000 && r.ffmpeg) { const partials=[file.replace(/\.mp4$/i,".ts"),`${file}.ts`]; const partial=partials.find(path=>{try{return statSync(path).size>0;}catch{return false;}}); if(partial) { try { if(await (d.remux??defaultRemux)(r.ffmpeg,partial,file)) r.bytes=statSync(file).size; } catch { /* the partial is retained for a later local recovery */ } } }
      const signal = block(err); if (signal) { for (const h of covered) serviceWall().reportBlock(h, r.route, signal); }
      if (now(d)-r.started <= 15_000 || r.bytes === 0) { r.state = "discarded"; }
      else if (code === 0 || r.state === "stopping" || r.bytes > 0) r.state = "finished";
      else { r.state = "failed"; r.error = signal ? "YouTube asked the Stack to stop. Wait before recording again." : "The recording process ended before it produced a file. Check the live stream and try again."; }
      if (r.state === "discarded") { for(const path of files)rmSync(path,{force:true}); r.bytes=0; r.error="The recording stopped before 15 seconds, so its partial file was discarded."; }
    })();
    return { recording: id };
  } catch (e) { r.token?.revoke(); records.delete(id); rmSync(file,{force:true}); throw e; }
}
export function recordingState(id: string) { const r=records.get(id); if(!r)return null; try { r.bytes=statSync(r.file).size; } catch {} return { id:r.id, state:r.state, caller:r.caller, bytes:r.bytes, seconds:Math.max(0,Math.floor((now()-r.started)/1000)), ...(r.error?{error:r.error}:{}) }; }
export async function stopRecording(id: string, d: LiveDeps = {}) { const r=records.get(id); if(!r)return null; if(r.state!=="recording")return recordingState(id); r.state="stopping"; try { r.child?.kill("SIGINT"); } catch {} r.timer=setTimeout(()=>{ if(r.state==="stopping") try { r.child?.kill("SIGKILL"); } catch {} }, d.stopWaitMs ?? 30_000); return recordingState(id); }
export function recordingFile(id: string) { const r=records.get(id); if(!r || r.state!=="finished")return null; try{return { path:r.file, size:statSync(r.file).size };}catch{return null;} }
