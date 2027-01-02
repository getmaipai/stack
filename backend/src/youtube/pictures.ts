import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDir } from '@/lib/paths';
import { egressFetch } from '@/egress/door';

const MAX = 2 * 1024 * 1024;
const CAP = 256 * 1024 * 1024;
const avatars = new Map<string, string>();
const banners = new Map<string, string>();
export const rememberBanner = (channel: string, candidates: string[]): void => remember(banners, channel, candidates);
export const rememberAvatar = (channel: string, candidates: string[]): void => remember(avatars, channel, candidates);
function remember(kept: Map<string, string>, channel: string, candidates: string[]): void {
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(channel)) return;
  const valid = candidates.find((value) => { try { const url = new URL(value); return url.protocol === 'https:' && ['ytimg.com','ggpht.com','googleusercontent.com','youtube.com'].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`)); } catch { return false; } });
  if (!valid) return;
  kept.delete(channel); kept.set(channel, valid);
  while (kept.size > 512) kept.delete(kept.keys().next().value!);
}
export class YouTubePictureCache {
  constructor(private readonly root = join(dataDir, 'youtube-pictures'), private readonly send: typeof egressFetch = egressFetch) {}
  async get(kind: 'video' | 'channel' | 'banner', id: string, route?: string, frame = false): Promise<{ bytes: Uint8Array; type: string } | null> {
    const address = kind === 'video' ? (/^[A-Za-z0-9_-]{11}$/.test(id) ? `https://i.ytimg.com/vi/${id}/${frame ? 'mq2' : 'mqdefault'}.jpg` : '') : (kind === 'banner' ? banners : avatars).get(id);
    if (!address) return null;
    const key = `${kind}-${id}${frame && kind === 'video' ? '-frame' : ''}`; const path = join(this.root, `${key}.img`); const meta = `${path}.type`;
    try { const bytes = new Uint8Array(await readFile(path)); const type = await readFile(meta, 'utf8'); await writeFile(`${path}.used`, String(Date.now())); return { bytes, type }; } catch {}
    const url = new URL(address); const allowed = ['ytimg.com','ggpht.com','googleusercontent.com','youtube.com'].some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
    if (url.protocol !== 'https:' || !allowed) throw new Error('The remembered picture address is not allowed. Request the channel again.');
    const response = await this.send('youtube', url.href, { egress: route, maxRedirects: 0, background: false });
    if (!response.ok) throw new Error(`The picture request failed with status ${response.status}. Request it again later.`);
    const type = (response.headers.get('content-type') || '').split(';')[0]!.toLowerCase();
    if (!type.startsWith('image/')) throw new Error('The picture host returned non-image data. Request it again later.');
    const bytes = new Uint8Array(await response.arrayBuffer()); if (bytes.byteLength > MAX) throw new Error('The picture exceeds the 2 MiB limit.');
    await mkdir(this.root, { recursive: true }); await writeFile(path, bytes); await writeFile(meta, type); await writeFile(`${path}.used`, String(Date.now())); await this.evict(); return { bytes, type };
  }
  private async evict() { let files: Array<{ path: string; size: number; used: number }> = []; try { for (const name of await readdir(this.root)) if (name.endsWith('.img')) { const path = join(this.root, name), info = await stat(path); let used=info.mtimeMs; try { used=Number(await readFile(`${path}.used`,'utf8'))||used; } catch {} files.push({path,size:info.size,used}); } } catch {} let total=files.reduce((n,f)=>n+f.size,0); for (const f of files.sort((a,b)=>a.used-b.used)) { if(total<=CAP) break; await unlink(f.path).catch(()=>{}); await unlink(`${f.path}.type`).catch(()=>{}); await unlink(`${f.path}.used`).catch(()=>{}); total-=f.size; } }
}
