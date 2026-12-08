// The publish gate for the Stack docs site. sync-docs.ts calls it for every page it copies, and the build stops
// when a page breaks a rule that is not already listed in pages-baseline.json.
// The rules are the "publish gate" in the doc-standard skill (~/.claude/skills/doc-standard/SKILL.md).
// A baseline entry is visible debt: it names a page and the rule it still breaks, and the build prints it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export type PageType = 'tutorial' | 'how-to' | 'reference' | 'explanation' | 'decision';
export const PAGE_TYPES: PageType[] = ['tutorial', 'how-to', 'reference', 'explanation', 'decision'];

export type Entry = {
  slug: string;
  src: string;          // path of the source file, relative to the docs root
  type?: string;
  audience?: string;    // 'user' or 'developer'
  generated?: boolean;  // a generated page is exempt from the summary and length rules
};

const SUMMARY_WORDS = 60;       // aim for 40; fail over 60
const LENGTH_LIMIT = 800;       // tutorial, how-to, explanation, decision
const BANNED_LINK_TEXT = /^(click here|here|this|this page|this document|this link|link|read more|more|see more)$/i;
const BANNED_WORDS = /\b(delve|seamless|robust|leverage|empower|streamline|game-changer)\b/i;
// Words Apple's style guide says to avoid in user help (doc-standard skill, "Words to avoid").
const USER_AVOID = /\b(click on|tap on|e\.g\.|i\.e\.|etc\.|and\/or|in order to|via|versus|please|simply|just|let you|lets you|launch|activate|enable|disable|uncheck|hover|toggle|long press|error message|crash|bug|cursor|GUI|whitelist|blacklist|wheelchair-bound|visually impaired|hearing impaired|handicapped)\b|\bwe\b|\busers?\b(?! (account|name|docs|guide))/i;
const EMOJI = /\p{Extended_Pictographic}/u;

const stripCode = (s: string) => s.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

export function checkPage(entry: Entry, root: string): string[] {
  const raw = readFileSync(resolve(root, entry.src), 'utf8').replace(/^---\n[\s\S]*?\n---\n/, '');
  const text = stripCode(raw);
  const out: string[] = [];

  if (!entry.type || !PAGE_TYPES.includes(entry.type as PageType)) out.push('type');
  if (entry.audience !== 'user' && entry.audience !== 'developer') out.push('audience');
  if (entry.audience === 'user') {
    // A user page is plain. A task page stays under 900 words (a reference tour of screens is exempt), and no setting keys or internal ticket IDs appear in the text.
    // Commands and paths in code font are allowed: they are what the reader types or opens. "API" is allowed where the other program's screen says it.
    const bare = raw.replace(/```[\s\S]*?```/g, '');
    if ([...bare.matchAll(/\bstack\.[a-z_]+\.[a-z_.]+/g)].some((m) => !/\.(log|json|md)$/.test(m[0])) || /\b[A-Z]{2,}(-[A-Z0-9]+)*-\d+\b/.test(bare)) out.push('user-jargon');
    if (USER_AVOID.test(stripCode(raw))) out.push('user-wording');
    if (/!/.test(bare.replace(/!\[/g, ''))) out.push('user-exclaim');
  }

  const lines = text.split('\n');
  const h1 = lines.filter((l) => /^# /.test(l)).length;
  if (h1 > 1) out.push('one-h1');

  // Summary: the first paragraph after the title, before any heading, list or table.
  if (!entry.generated) {
    const afterTitle = text.replace(/^<!--[\s\S]*?-->\s*/, '').replace(/^# .+\n+/, '');
    const first = afterTitle.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^<!--/.test(p)) ?? '';
    if (!first || /^(#|[-*>|]|\d+\.)/.test(first)) out.push('summary-missing');
    else if (words(first) > SUMMARY_WORDS) out.push('summary-long');
  }

  // Length
  if (entry.type !== 'reference' && !entry.generated && words(text) > (entry.audience === 'user' ? 900 : LENGTH_LIMIT)) out.push('length');

  // Headings: no skipped levels
  let prev = 1;
  for (const l of lines) {
    const m = l.match(/^(#{1,6}) /);
    if (!m) continue;
    const level = m[1].length;
    if (level > prev + 1) { out.push('heading-skip'); break; }
    prev = level;
  }

  // Links: descriptive text, no bare URL as text, one text one target
  const seen = new Map<string, string>();
  for (const m of text.matchAll(/\[([^\]]*)\]\(([^)\s]+)[^)]*\)/g)) {
    const label = m[1].trim();
    const target = m[2];
    if (BANNED_LINK_TEXT.test(label) || /^https?:\/\//i.test(label)) { out.push('link-text'); break; }
    const key = label.toLowerCase();
    if (seen.has(key) && seen.get(key) !== target.split('#')[0]) { out.push('link-duplicate'); break; }
    seen.set(key, target.split('#')[0]);
  }
  // Dead relative links
  for (const m of text.matchAll(/\]\(([^)\s#]+)(#[^)\s]*)?\)/g)) {
    const t = m[1];
    if (/^(https?:|mailto:|\/)/.test(t)) continue;
    if (!existsSync(resolve(dirname(resolve(root, entry.src)), t))) { out.push('link-dead'); break; }
  }

  // Voice: em dash, emoji, filler words
  if (text.includes('—')) out.push('em-dash');
  if (EMOJI.test(text)) out.push('emoji');
  if (BANNED_WORDS.test(text)) out.push('filler-word');

  return [...new Set(out)];
}

export function runGate(entries: Entry[], root: string, baselinePath: string): void {
  if (process.env.WRITE_BASELINE) {
    // Adopting the gate: record today's violations once. Never re-run this to hide a new one.
    const all: Record<string, string[]> = {};
    for (const entry of entries) { const found = checkPage(entry, root); if (found.length) all[entry.src] = found; }
    writeFileSync(baselinePath, JSON.stringify(all, null, 2) + '\n');
    console.log(`publish gate: wrote ${Object.keys(all).length} baseline entries to ${baselinePath}`);
    return;
  }
  const baseline: Record<string, string[]> = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : {};
  const failures: string[] = [];
  let debt = 0;
  for (const entry of entries) {
    const found = checkPage(entry, root);
    const allowed = new Set(baseline[entry.src] ?? []);
    const fresh = found.filter((rule) => !allowed.has(rule));
    debt += found.length - fresh.length;
    if (fresh.length) failures.push(`  ${entry.src}: ${fresh.join(', ')}`);
  }
  if (debt) console.log(`publish gate: ${debt} known violation(s) listed in pages-baseline.json; fix a page and remove its entry.`);
  if (failures.length) {
    console.error('publish gate failed. Fix these pages (rules: doc-standard skill, section 7):\n' + failures.join('\n'));
    process.exit(1);
  }
  console.log(`publish gate: ${entries.length} pages checked.`);
}
