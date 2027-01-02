export type YouTubeReadErrorKind = 'bot_check' | 'sign_in' | 'age' | 'geo' | 'gone' | 'live' | 'upcoming' | 'members' | 'paid' | 'transient' | 'refused';

export class YouTubeReadError extends Error {
  readonly name = 'YouTubeReadError';
  /** When a premiere or a scheduled stream starts, if YouTube said. */
  startsAt?: string;
  constructor(readonly kind: YouTubeReadErrorKind, message: string) { super(message); }
}

export class NoPlainAddressError extends YouTubeReadError {
  readonly diagnostics: { totalFormats: number; plainUrl: number; ciphered: number; serverAbrStreamingUrl: boolean };
  constructor(diagnostics: { totalFormats: number; plainUrl: number; ciphered: number; serverAbrStreamingUrl: boolean }) {
    super('refused', 'This video has no plain address yet. The Stack cannot relay it.');
    this.diagnostics = diagnostics;
  }
}

export function isBlock(error: unknown): boolean {
  return error instanceof YouTubeReadError && (error.kind === 'bot_check' || error.kind === 'sign_in');
}

export function classifyStatus(status: number): YouTubeReadErrorKind | undefined {
  // A bare 403 is an explicit upstream block signal; treating it as transient could invite callers to retry into a block.
  if (status === 429 || status === 403) return 'bot_check';
  if (status === 401) return 'sign_in';
  if (status === 404 || status === 410) return 'gone';
  if (status >= 500 || status >= 400) return 'transient';
  return undefined;
}

export function classifyPlayerStatus(status: unknown, reason: unknown): YouTubeReadErrorKind | undefined {
  const s = String(status || '').toUpperCase();
  const r = String(reason || '').toLowerCase();
  if (/not a bot|captcha|unusual traffic/.test(r)) return 'bot_check';
  if (s === 'AGE_CHECK_REQUIRED' || /age.?restrict|age verification|confirm your age/.test(r)) return 'age';
  if (/private video|this video is private|video is private/.test(r)) return 'gone';
  if (s === 'LOGIN_REQUIRED') return /confirm you.{0,8}not a bot|not a bot|captcha/.test(r) ? 'bot_check' : /confirm your age|age.?restrict|age verification/.test(r) ? 'age' : 'sign_in';
  if (/unavailable in your country|geo.?restrict|not available in your region/.test(r)) return 'geo';
  if (/members?.only|channel'?s members|join this channel/.test(r)) return 'members';
  if (/requires payment|paid content|purchase (this|the) (video|movie)|rent or buy/.test(r)) return 'paid';
  if (/premier|upcoming|will begin/.test(r)) return 'upcoming';
  if (s === 'LIVE_STREAM_OFFLINE' || /offline/.test(r)) return 'live';
  if (s === 'ERROR' || s === 'UNPLAYABLE' || s === 'CONTENT_CHECK_REQUIRED') return 'gone';
  return undefined;
}
