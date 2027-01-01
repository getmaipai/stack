import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const hosts = ["youtube.com", "youtu.be", "youtube-nocookie.com", "youtube.googleapis.com", "youtubei.googleapis.com", "googlevideo.com", "ytimg.com", "ggpht.com", "yt3.googleusercontent.com", "sponsor.ajay.app", "dearrow.ajay.app", "dearrow-thumb.ajay.app", "returnyoutubedislikeapi.com", "accounts.google.com", "oauth2.googleapis.com", "jnn-pa.googleapis.com"];
const call = /(?:(?<![\w])fetch\s*\(|(?<![\w])egressFetch\s*\(|\bcurl\b|\bwget\b|Bun\.connect\s*\(|\.goto\s*\()/i;
const childCall = /(?:Bun\.)?spawn(?:Sync)?\s*\([^\n]*\byt-dlp\b|(?:^|\s)yt-dlp\s/;
export function findLiveCalls(file: string, text: string): Array<{ file: string; line: number; text: string }> {
  return text.split(/\r?\n/).flatMap((line, index) => {
    if (!call.test(line) && !childCall.test(line)) return [];
    const match = line.match(/https?:\/\/([^/\s"'`]+)/i);
    if (!match) return [];
    const host = match[1]!.toLowerCase().replace(/:\d+$/, "");
    return hosts.some((base) => host === base || host.endsWith(`.${base}`)) || /invidious|piped/.test(host) ? [{ file, line: index + 1, text: line.trim() }] : [];
  });
}
function files(dir: string): string[] { return readdirSync(dir).flatMap((name) => { const path = join(dir, name); const stat = statSync(path); return stat.isDirectory() ? files(path) : /\.(?:ts|tsx|js|mjs|sh)$/.test(name) ? [path] : []; }); }
if (import.meta.main) {
  const root = dirname(import.meta.dir);
  const found = ["backend/tests", "scripts"].flatMap((dir) => files(join(root, dir)).flatMap((file) => findLiveCalls(file, readFileSync(file, "utf8"))));
  if (found.length) { for (const item of found) console.error(`${item.file}:${item.line}: covered service URL in a live-call expression: ${item.text}`); process.exitCode = 1; }
}
