import type { BlockSignal } from "@/egress/serviceWall/wall";
/** Interpret only actual throttles on any line; sign-in walls require yt-dlp's ERROR prefix. */
export function classifyChildBlock(stderr: string): BlockSignal | null {
  const lines = stderr.split(/\r?\n/);
  if (lines.some((line) => /http error 429|too many requests/i.test(line))) return "http_429";
  if (lines.some((line) => /captcha|bot check|confirm you.{0,8}not a bot/i.test(line))) return "bot_check";
  const errors = lines.filter((line) => /^ERROR:/i.test(line)).join("\n");
  if (/sign in to confirm you(?:'|’)re not a bot/i.test(errors)) return "bot_check";
  if (/sign in to confirm your age|is private|private video/i.test(errors)) return null;
  if (/sign in to confirm|login required|please sign in|log in to/i.test(errors)) return "sign_in_wall";
  return null;
}
