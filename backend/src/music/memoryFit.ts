// R12f: the song length that fits the memory there is. A song steps down (shorter) instead of failing when memory is short.
// The table of measured peaks per length lives in the pack (packs/yue2-3b-q8-gguf/yue2cpp.ts, YUE2CPP_MEMORY_TABLE); this file only reads it.

/** The lengths a song steps down through, longest first. A request between two rungs steps to the rung below it. */
export const SONG_STEP_DOWN_SECONDS = [180, 90, 60, 30] as const;
export type MemoryTable = Record<(typeof SONG_STEP_DOWN_SECONDS)[number], { peakBytes: number | null }>;

/** The next shorter rung below `seconds`, or null when it is at or under the shortest rung (a song is never made shorter than 30 s by stepping down). */
export function nextShorterSeconds(seconds: number): number | null {
  return SONG_STEP_DOWN_SECONDS.find((rung) => rung < seconds) ?? null;
}

/** The measured peak for a song of `seconds`: the entry of the smallest rung at or above it, or null when that rung is not measured yet. */
export function measuredPeak(seconds: number, table: MemoryTable): number | null {
  const rung = [...SONG_STEP_DOWN_SECONDS].reverse().find((candidate) => candidate >= seconds) ?? SONG_STEP_DOWN_SECONDS[0];
  return table[rung].peakBytes;
}

/** The longest length at or under `requested` whose measured peak fits `availableBytes`. A length with no measurement is trusted. When nothing fits, the shortest rung is
 * asked for (the song is made as short as the engine allows, not refused). A request already under the shortest rung is left alone. */
export function fitSeconds(requested: number, availableBytes: number, table: MemoryTable): { seconds: number; steppedDown: boolean } {
  let seconds = requested;
  for (;;) {
    const peak = measuredPeak(seconds, table);
    if (peak === null || peak <= availableBytes) return { seconds, steppedDown: seconds !== requested };
    const next = nextShorterSeconds(seconds);
    if (next === null) return { seconds, steppedDown: seconds !== requested };
    seconds = next;
  }
}
