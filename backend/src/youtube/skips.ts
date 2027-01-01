import { createHash } from "node:crypto";
import { egressFetch } from "@/egress/door";

type Send = typeof egressFetch;
export interface SkipSwitches { sponsorblock?: boolean; dearrow?: boolean; dislikes?: boolean; egress?: string; /** Local-only cache partition hint; never sent. */ opaqueKey?: string; send?: Send; }
export interface SkipResult { segments: unknown[]; branding: unknown | null; dislikes: unknown | null; }
const empty = (): SkipResult => ({ segments: [], branding: null, dislikes: null });

export async function lookupSkips(videoId: string, switches: SkipSwitches = {}): Promise<SkipResult> {
  if (!(switches.sponsorblock || switches.dearrow || switches.dislikes)) return empty();
  const send = switches.send ?? egressFetch;
  const prefix = createHash("sha256").update(videoId).digest("hex").slice(0, 4);
  const get = async (url: string): Promise<any> => {
    try { const response = await send("youtube", url, { ...(switches.egress ? { egress: switches.egress } : {}), background: true, maxRedirects: 0 }); if (!response.ok) return null; return await response.json(); } catch { return null; }
  };
  const out = empty();
  if (switches.sponsorblock) {
    const rows = await get(`https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${encodeURIComponent(JSON.stringify(["sponsor", "intro", "outro", "selfpromo", "interaction", "preview", "music_offtopic", "filler"]))}`);
    if (Array.isArray(rows)) out.segments = rows.filter((row) => row?.videoID === videoId);
  }
  if (switches.dearrow) { const rows = await get(`https://sponsor.ajay.app/api/branding/${prefix}`); out.branding = rows && typeof rows === "object" ? rows[videoId] ?? null : null; }
  if (switches.dislikes) out.dislikes = await get(`https://returnyoutubedislikeapi.com/votes?videoId=${encodeURIComponent(videoId)}`);
  return out;
}
