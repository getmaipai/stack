// Some speech models now and then keep talking after the words run out and
// never stop. Every engine's WAV passes through here: audio far longer than
// its text could take is ended at the limit and the engine is told to stop.
import { wavFormat } from "@/lib/ttsDelivery";

/** Room for a slow start and pauses, then about half the normal speaking rate. */
const BASE_SECONDS = 8;
const SECONDS_PER_CHARACTER = 0.15;
/** Chinese, Japanese and Korean characters each carry about a syllable or more. */
const SECONDS_PER_DENSE_CHARACTER = 0.4;
const DENSE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

export function speechCapSeconds(text: string): number {
  const characters = [...text].length;
  const dense = text.match(DENSE)?.length ?? 0;
  return Math.ceil(BASE_SECONDS + (characters - dense) * SECONDS_PER_CHARACTER + dense * SECONDS_PER_DENSE_CHARACTER);
}

/** A body that is not a WAV this Stack understands passes through unchanged. */
export function capSpeech(body: ReadableStream<Uint8Array>, text: string, onRunaway: (capSeconds: number) => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const seconds = speechCapSeconds(text);
  const head = new Uint8Array(44);
  let seen = 0;
  let limit = Number.POSITIVE_INFINITY;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) return controller.close();
      if (seen < 44) {
        head.set(value.subarray(0, 44 - seen), seen);
        if (seen + value.byteLength >= 44) {
          const format = wavFormat(head);
          if (format) limit = 44 + seconds * format.bytesPerSecond;
        }
      }
      if (seen + value.byteLength <= limit) {
        seen += value.byteLength;
        return controller.enqueue(value);
      }
      controller.enqueue(value.subarray(0, limit - seen));
      controller.close();
      onRunaway(seconds);
      await reader.cancel("speech ran past its limit").catch(() => {});
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}
