/** CAPTCHA detection only. This module never interacts with or solves a challenge. */
export interface ChallengeProbe {
  frameUrls(): string[];
  hasSelector(selector: string): Promise<boolean>;
  title(): Promise<string>;
  innerText(): Promise<string>;
}

const markers = [
  { kind: "recaptcha", frames: ["google.com/recaptcha", "recaptcha.net/recaptcha"], selectors: [".g-recaptcha", "[data-sitekey][class*=recaptcha]"], patterns: [] },
  { kind: "hcaptcha", frames: ["hcaptcha.com/", "newassets.hcaptcha.com/"], selectors: [".h-captcha", "[data-sitekey][class*=hcaptcha]"], patterns: [] },
  { kind: "turnstile", frames: ["challenges.cloudflare.com/turnstile/"], selectors: [".cf-turnstile", "[name=cf-turnstile-response]"], patterns: [] },
  { kind: "human-check-interstitial", frames: [], selectors: [], patterns: [/just a moment/i, /verify you are human/i, /checking if the site connection is secure/i] },
] as const;

const PROBE_TIMEOUT_MS = 1500;

/** A failed or slow probe is treated as no challenge. */
export async function detectChallenge(page: ChallengeProbe): Promise<{ kind: string } | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      (async () => {
        const [frames, title, text] = await Promise.all([page.frameUrls(), page.title(), page.innerText()]);
        for (const marker of markers) {
          if (marker.frames.some((part) => frames.some((url) => url.toLowerCase().includes(part)))) return { kind: marker.kind };
          for (const selector of marker.selectors) if (await page.hasSelector(selector)) return { kind: marker.kind };
          if (marker.patterns.some((pattern) => pattern.test(`${title}\n${text.length <= 600 ? text : ""}`))) return { kind: marker.kind };
        }
        return null;
      })(),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), PROBE_TIMEOUT_MS); }),
    ]);
    return result;
  } catch { return null; } finally { clearTimeout(timer); }
}
