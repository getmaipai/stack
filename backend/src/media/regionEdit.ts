import { z } from "zod";
import type { Clip, EditOp } from "./editOps";

export const RegionEditRegion = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), w: z.number().gt(0).max(1), h: z.number().gt(0).max(1), from_s: z.number().min(0).max(600).default(0), to_s: z.number().gt(0).max(600) }).strict()
  .refine((r) => r.x + r.w <= 1 && r.y + r.h <= 1 && r.to_s > r.from_s, "region and time range must fit inside the clip");
export const RegionEditEffect = z.enum(["blur", "brighten", "mute-colour"]);
export type RegionEditRegion = z.infer<typeof RegionEditRegion>;
export type RegionEditEffect = z.infer<typeof RegionEditEffect>;

/** Convert a fractional rectangle and a bounded time interval to the edit op consumed by media.edit. */
export function regionEditOps(region: RegionEditRegion, effect: RegionEditEffect): Extract<EditOp, { op: "region_edit" }> {
  const checked = RegionEditRegion.parse(region);
  const kind = RegionEditEffect.parse(effect);
  return { op: "region_edit", ...checked, effect: kind };
}

/** A crop/effect/overlay chain, with the effect enabled only while the rectangle and time interval are active. */
export function regionEditFilterGraph(clip: Clip, op: Extract<EditOp, { op: "region_edit" }>): string {
  const width = clip.probe.width ?? 1280, height = clip.probe.height ?? 720;
  const x = Math.floor(op.x * width / 2) * 2, y = Math.floor(op.y * height / 2) * 2;
  const w = Math.max(2, Math.floor(op.w * width / 2) * 2), h = Math.max(2, Math.floor(op.h * height / 2) * 2);
  const effect = op.effect === "blur" ? "gblur=sigma=12" : op.effect === "brighten" ? "eq=brightness=0.18" : "hue=s=0";
  const end = `between(t\\,${op.from_s}\\,${op.to_s})`;
  return `[0:v:0]split[base][source];[source]crop=${w}:${h}:${x}:${y},${effect}[patch];[base][patch]overlay=${x}:${y}:enable='${end}':eof_action=pass,format=yuv420p[v]`;
}

export function regionEditArgs(ffmpeg: string, clip: Clip, output: string, op: Extract<EditOp, { op: "region_edit" }>): string[] {
  const args = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", clip.path, "-filter_complex", regionEditFilterGraph(clip, op), "-map", "[v]", "-map", "0:a:0?", "-sn", "-dn", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"];
  if (clip.probe.has_audio) args.push("-c:a", "copy");
  return [...args, "-movflags", "+faststart", output];
}
