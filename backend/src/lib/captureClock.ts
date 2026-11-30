// BROWSER-18: real capture times. Pictures and sound reach the Stack late and in batches (a JPEG after the guest's compositor, base64 and the pipe;
// four Opus packets in one read), so the arrival time says little about when something happened. Each stream has its own source timeline (the guest
// browser's frame time; the packet count times 20 ms) and this filter places that timeline on the Stack's clock: the offset is the smallest
// (arrival minus source time) seen in the last window, which is the sample with the least waiting in it.
export class OffsetFilter {
  private samples: Array<{ arrival: number; delta: number }> = [];
  constructor(private readonly windowMs = 10_000) {}

  observe(sourceMs: number, arrivalMs: number): void {
    this.samples.push({ arrival: arrivalMs, delta: arrivalMs - sourceMs });
    while (this.samples.length > 0 && this.samples[0]!.arrival < arrivalMs - this.windowMs) this.samples.shift();
  }

  map(sourceMs: number): number {
    let least = Infinity;
    for (const sample of this.samples) if (sample.delta < least) least = sample.delta;
    return sourceMs + (Number.isFinite(least) ? least : 0);
  }
}
