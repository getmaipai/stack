import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { dataDir } from '@/lib/paths';
import { egressFetch } from '@/egress/door';
import { parseStoryboard } from './parsers';

export type StoryboardLevel = { template: string; width: number; height: number; count: number; columns: number; rows: number; interval: number };
const MAX_SHEET_BYTES = 8 * 1024 * 1024;

function safeAddress(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('The storyboard address is invalid. Resolve the video again.'); }
  const host = url.hostname.toLowerCase();
  const allowed = ['youtube.com', 'ytimg.com', 'googlevideo.com'].some((domain) => host === domain || host.endsWith(`.${domain}`)) || host.endsWith('.googleusercontent.com');
  if (url.protocol !== 'https:' || !allowed) throw new Error('The storyboard address uses an unsupported host. Resolve the video again.');
  return url;
}

export function storyboardLevels(spec: string): StoryboardLevel[] {
  return parseStoryboard(spec) as StoryboardLevel[];
}

export function sheetAddress(level: StoryboardLevel, sheet: number): string {
  const sheets = Math.ceil(level.count / (level.columns * level.rows));
  if (!Number.isInteger(sheet) || sheet < 0 || sheet >= sheets) throw new Error('That storyboard sheet number is out of range.');
  return safeAddress(level.template.replace('$M', String(sheet))).href;
}

export class StoryboardCache {
  constructor(
    private readonly root = join(dataDir, 'youtube-storyboards'),
    private readonly cap = 256 * 1024 * 1024,
    private readonly send: typeof egressFetch = egressFetch,
  ) {}

  private file(video: string, level: number, sheet: number): string {
    if (!/^[A-Za-z0-9_-]{11}$/.test(video) || !Number.isInteger(level) || level < 0 || !Number.isInteger(sheet) || sheet < 0) throw new Error('Invalid storyboard key.');
    return join(this.root, video, String(level), `${sheet}.img`);
  }

  async get(video: string, levelIndex: number, sheet: number, levels: StoryboardLevel[], route?: string): Promise<Uint8Array> {
    const path = this.file(video, levelIndex, sheet);
    const level = levels[levelIndex];
    if (!level) throw new Error('That storyboard level is unavailable.');
    try {
      const bytes = await readFile(path);
      await writeFile(`${path}.used`, String(Date.now()));
      return new Uint8Array(bytes);
    } catch { /* Cache miss. */ }

    const response = await this.send('youtube', sheetAddress(level, sheet), { egress: route, maxRedirects: 0, background: false });
    if (!response.ok) throw new Error(`The storyboard image could not be fetched (status ${response.status}). Try again.`);
    const type = (response.headers.get('content-type') || '').split(';')[0]!.toLowerCase();
    if (!type.startsWith('image/')) throw new Error('The storyboard host did not return an image. Try again later.');
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_SHEET_BYTES) throw new Error('The storyboard sheet exceeds the 8 MiB limit.');
    await mkdir(join(this.root, video, String(levelIndex)), { recursive: true });
    await writeFile(path, bytes);
    await writeFile(`${path}.used`, String(Date.now()));
    await this.evict();
    return bytes;
  }

  private async evict(): Promise<void> {
    const files: Array<{ path: string; size: number; used: number }> = [];
    const walk = async (directory: string): Promise<void> => {
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) { await walk(path); continue; }
        if (!entry.name.endsWith('.img')) continue;
        const info = await stat(path);
        let used = info.mtimeMs;
        try { used = Number(await readFile(`${path}.used`, 'utf8')) || used; } catch { /* Use mtime. */ }
        files.push({ path, size: info.size, used });
      }
    };
    await walk(this.root);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    for (const file of files.sort((a, b) => a.used - b.used)) {
      if (total <= this.cap) break;
      await unlink(file.path).catch(() => undefined);
      await unlink(`${file.path}.used`).catch(() => undefined);
      total -= file.size;
    }
  }
}
