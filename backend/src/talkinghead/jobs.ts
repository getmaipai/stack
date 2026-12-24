// The job runner behind POST /v1/videos/talking-head (TALKINGHEAD-01). The picture and the speech never ride on the job record (which Home lists
// and the event feed carries): the route stashes the bytes under a token, the runner takes them once, and the finished clip waits in the service's
// short in-memory keep. The job is a generator on the video queue, so it runs one at a time with every other heavy video job and only when the
// governor admits its memory; a refusal there reaches the caller as the job's plain reason.
import { registerJobRunner, type Job } from "@/lib/jobs";
import { TALKINGHEAD_MEASURED, TALKINGHEAD_PEAK_BYTES } from "@/packs/talkinghead-f16/talkinghead";
import { keepTalkingHeadResult, talkingHead, TalkingHeadError, unstashTalkingHeadInput } from "./talkingHead";

export const TALKING_HEAD_JOB_KIND = "talking_head";

export interface TalkingHeadJobResult {
  /** Counts and sizes only: the clip stays in the service's short in-memory keep, never on the job record. */
  frames?: number; fps?: number; width?: number; height?: number; seconds?: number; bytes?: number; ms?: number; peakBytes?: number | null; hasAudio?: boolean; seed?: number | null;
  faceBox?: { x: number; y: number; w: number; h: number } | null;
  /** A refusal the person can act on is the job's answer, not a Stack failure. */
  rejected?: { code: string; message: string; status: number };
}

export function registerTalkingHeadJobs(): void {
  registerJobRunner(TALKING_HEAD_JOB_KIND, async (job: Job, signal, progress): Promise<TalkingHeadJobResult> => {
    const token = String((job.input as { token?: string } | null)?.token ?? "");
    const input = unstashTalkingHeadInput(token);
    if (!input) return { rejected: { code: "failed", message: "The picture was not received. Send it again.", status: 400 } };
    try {
      const result = await talkingHead.run(input, { signal, onStatus: (status, fraction) => progress({ status, ...(fraction === undefined ? {} : { percent: Math.round(fraction * 100) }) }) });
      keepTalkingHeadResult(job.id, result);
      return { frames: result.frames, fps: result.fps, width: result.width, height: result.height, seconds: result.seconds, bytes: result.mp4.byteLength, ms: result.ms, peakBytes: result.peakBytes, hasAudio: result.hasAudio, seed: result.seed, faceBox: result.faceBox };
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof TalkingHeadError) return { rejected: { code: error.code, message: error.message, status: error.status } };
      throw error;
    }
  }, { generator: { role: "video", memory: () => ({ requestedBytes: TALKINGHEAD_PEAK_BYTES, measuredPeakBytes: TALKINGHEAD_MEASURED.footprintBytes, engine: "talkinghead" }) } });
}
