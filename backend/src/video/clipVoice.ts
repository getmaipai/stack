// LIPSYNC-03: the Stack's own voice for a clip's spoken lines, and its recognizer's word times. A film's lines arrive at the make door as text; the Stack
// speaks them here with the voice engine chat uses (VoxCPM2 cloning one of its pinned starter clips), so Home stays a frontend and sends no audio. The clip's
// model has already picked a speaker by then, so the starter voice is chosen from the pitch of the clip's own voice: a higher voice gets the woman's clip, a
// lower one the man's. Best effort throughout: no voice engine, no starter voices or any failure means no clean voice, and the clip keeps its own.
import { writeFileSync } from "@/lib/fs";
import { EngineUnavailableError, getRoleStatus, openRoleSession, roleSessionActive, speakRole, speechForm, ttsEngineInEffect } from "@/lib/supervisor";
import { mouthWords } from "@/speech/mouthTimings";
import { isVoxcpm2Engine } from "@/speech/ttsEngines";
import type { TimedWord } from "@/speech/transcriptSpans";
import womanClip from "@/speech/starter-voices/starter-clear-even-us.flac" with { type: "file" };
import manClip from "@/speech/starter-voices/starter-easygoing-us.flac" with { type: "file" };

/** The two starter voices a clip's lines are spoken in (the cleanest American clips by their measured clone quality), and the pitch that tells them apart. */
export const CLIP_VOICES = { woman: { id: "starter-clear-even-us", clip: womanClip }, man: { id: "starter-easygoing-us", clip: manClip } } as const;
export const CLIP_VOICE_PITCH_SPLIT_HZ = 165;
/** What every starter clip says (they were all designed from this one passage). Sent with the clip, so the engine does not have to listen to it first. */
export const STARTER_CLIP_WORDS = "Hey, so I was just thinking, the kettle's already boiled. Do you want a cup of tea? Yeah, I'm not totally sure, but I think we left the umbrella by the back door. Honestly, it was a pretty good day. We walked the dog, grabbed some lunch, and just hung out.";
/** The pause left between two sentences, so each can be placed on its own. */
const SENTENCE_PAUSE_S = 0.3;
const ENGINE_RATE = 24_000;

export function clipVoiceFor(pitchHz: number | null): (typeof CLIP_VOICES)[keyof typeof CLIP_VOICES] { return pitchHz !== null && pitchHz < CLIP_VOICE_PITCH_SPLIT_HZ ? CLIP_VOICES.man : CLIP_VOICES.woman; }

/** The lines as sentences, each spoken on its own: a sentence is then one stretch of sound with a pause on both sides. */
export function sentencesOf(lines: readonly string[]): string[] {
  return lines.flatMap((line) => line.match(/[^.!?…]+[.!?…]*["'”’)\]]*/gu) ?? []).map((sentence) => sentence.trim()).filter((sentence) => /[\p{L}\p{N}]/u.test(sentence));
}

/** 16-bit mono PCM as a WAV file. */
export function pcmWav(pcm: Uint8Array, rate: number): Uint8Array {
  const bytes = new Uint8Array(44 + pcm.length), view = new DataView(bytes.buffer);
  const tag = (at: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[at + i] = value.charCodeAt(i); };
  tag(0, "RIFF"); view.setUint32(4, bytes.length - 8, true); tag(8, "WAVE"); tag(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); tag(36, "data"); view.setUint32(40, pcm.length, true);
  bytes.set(pcm, 44); return bytes;
}

/** Speaks one sentence in the voice of the clip at `voiceUrl`; the engine's chunked WAV comes back as its bare 16-bit samples, or null when it could not speak. */
export type SpeakSentence = (text: string, voiceUrl: string, signal?: AbortSignal) => Promise<Uint8Array | null>;
const speakWithEngine: SpeakSentence = async (text, voiceUrl, signal) => {
  const spoken = await speakRole("tts", speechForm(text, voiceUrl, { voice_text: STARTER_CLIP_WORDS }), signal);
  if (!spoken.body || spoken.status !== 200) return null;
  const chunks: Uint8Array[] = []; let total = 0;
  for (const reader = spoken.body.getReader(); ;) { const { value, done } = await reader.read(); if (done) break; chunks.push(value); total += value.byteLength; }
  const wav = new Uint8Array(total); let at = 0; for (const chunk of chunks) { wav.set(chunk, at); at += chunk.byteLength; }
  // The engine's header is 44 bytes with a placeholder length; the samples follow it.
  return total > 44 ? wav.subarray(44, 44 + ((total - 44) & ~1)) : null;
};

export interface SpeakLinesInput { lines: readonly string[]; pitchHz: number | null; out: string; signal?: AbortSignal; speak?: SpeakSentence; engineReady?: () => boolean }
export type SpeakLinesResult = { ok: true; voice: string; sentences: number } | { ok: false; code: "no_lines" | "no_voice_engine" | "failed" | "cancelled" };

/** Writes the lines, spoken sentence by sentence with a short pause between, to `out` (24 kHz mono WAV). */
export async function speakLines(input: SpeakLinesInput): Promise<SpeakLinesResult> {
  const sentences = sentencesOf(input.lines); if (!sentences.length) return { ok: false, code: "no_lines" };
  // Only VoxCPM2 clones a clip without a helper download; the other engines speak one built-in voice, which may not suit the speaker in the picture.
  const ready = input.engineReady ?? (() => isVoxcpm2Engine(ttsEngineInEffect()));
  let engineReady = false; try { engineReady = ready(); } catch { engineReady = false; }
  if (!engineReady) return { ok: false, code: "no_voice_engine" };
  const voice = clipVoiceFor(input.pitchHz), speak = input.speak ?? speakWithEngine;
  // The voice engine takes a clip by address only, so the pinned clip is served to it from this process for as long as the lines take: loopback, a port of its own.
  const clip = new Uint8Array(await Bun.file(voice.clip).arrayBuffer());
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(clip, { headers: { "content-type": "audio/flac" } }) });
  try {
    const pause = new Uint8Array(Math.round(ENGINE_RATE * SENTENCE_PAUSE_S) * 2), parts: Uint8Array[] = [];
    for (const sentence of sentences) {
      const pcm = await speak(sentence, `http://127.0.0.1:${server.port}/${voice.id}.flac`, input.signal);
      if (input.signal?.aborted) return { ok: false, code: "cancelled" };
      if (!pcm || pcm.length < ENGINE_RATE / 5) return { ok: false, code: "failed" };
      if (parts.length) parts.push(pause); parts.push(pcm);
    }
    const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of parts) { all.set(part, at); at += part.length; }
    writeFileSync(input.out, pcmWav(all, ENGINE_RATE));
    return { ok: true, voice: voice.id, sentences: sentences.length };
  } catch (error) { return { ok: false, code: input.signal?.aborted ? "cancelled" : error instanceof EngineUnavailableError ? "no_voice_engine" : "failed" }; }
  finally { void server.stop(true); }
}

/** Word times for a 16 kHz mono voice from the Stack's recognizer, or null when it is busy with someone talking, not running, or reports no times. */
export async function recognizerWords(samples: Float32Array): Promise<TimedWord[] | null> {
  if (samples.length < 1600 || samples.length > 16_000 * 30) return null;
  if (getRoleStatus("stt").state !== "ready" || roleSessionActive("stt")) return null;
  const pcm = new Uint8Array(samples.length * 2), view = new DataView(pcm.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767), true);
  let session: Awaited<ReturnType<typeof openRoleSession>> | null = null;
  try {
    session = await openRoleSession("stt");
    const response = await fetch(`${session.baseUrl}/v1/audio/transcriptions/timed-span`, { method: "POST", headers: { "content-type": "application/json", ...session.engineHeaders }, body: JSON.stringify({ audio_base64: Buffer.from(pcmWav(pcm, 16_000)).toString("base64") }), signal: AbortSignal.timeout(60_000) });
    if (!response.ok) return null;
    return mouthWords(await response.json() as { tokens?: string[]; timestamps?: number[] }, samples.length / 16_000);
  } catch { return null; }
  finally { session?.release(); }
}
