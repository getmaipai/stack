// BROWSER-15: adaptive JPEG quality for the viewer's picture. Screencast frames of moving video are 150 to 250 KB each at 20 to 25 a second
// (up to 6 MB/s), more than a home Wi-Fi or Tailscale link carries steadily; Home then drops frames and the motion looks choppy. Each second the
// governor looks at the bytes just sent and returns a new quality when it should change, or null.
export const QUALITY_STEPS = [78, 64, 52, 42] as const;
/** Above this many bytes a second the picture steps down one quality level. */
export const HEAVY_BYTES_PER_SECOND = 3_500_000;
/** Below this it steps back up one level. */
export const LIGHT_BYTES_PER_SECOND = 1_000_000;

export class QualityGovernor {
  private level = 0;
  get quality(): number { return QUALITY_STEPS[this.level]!; }
  sample(bytesLastSecond: number): number | null {
    if (bytesLastSecond > HEAVY_BYTES_PER_SECOND && this.level < QUALITY_STEPS.length - 1) { this.level += 1; return this.quality; }
    if (bytesLastSecond < LIGHT_BYTES_PER_SECOND && this.level > 0) { this.level -= 1; return this.quality; }
    return null;
  }
}
