// Builds content/docs from the repo's own markdown (docs/user, a few docs/dev pages,
// the integration contract and the component list), so the site never holds a second copy.
// Generated files are git-ignored. Run: bun scripts/sync-docs.ts
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const repoRoot = resolve('../..');       // <repo>
const docsRoot = resolve('..');           // <repo>/docs
const STD_TAG = 'std-v0.4.2';
const requireGate = process.argv.includes('--require-gate');
const out = resolve('content/docs');
const GH = 'https://github.com/getmaipai/stack/blob/main/docs';
rmSync(out, { recursive: true, force: true });

type Doc = { src: string; slug: string; ext: 'mdx' | 'md'; title?: string; description?: string; type?: string; audience?: string; generated?: boolean };
const user = readdirSync(join(docsRoot, 'user')).filter((f) => f.endsWith('.md')).sort();
const decisions = readdirSync(join(docsRoot, 'decisions')).filter((f) => f.endsWith('.md') && f !== 'index.md' && f !== 'how-the-stack-works.md').sort();
const docs: Doc[] = [
  ...user.map((f): Doc => ({ src: `user/${f}`, slug: `user/${f === 'index.md' ? 'index' : f.replace(/\.md$/, '')}`, ext: 'mdx', audience: 'user', type: f === 'index.md' || f === 'privacy.md' ? 'explanation' : f === 'admin-page.md' ? 'reference' : 'how-to' })),
  { src: 'decisions/how-the-stack-works.md', slug: 'developers/how-it-works', ext: 'md', type: 'explanation' },
  { src: 'components.md', slug: 'developers/components', ext: 'md', type: 'reference', generated: true },
  { src: 'dev/installer.md', slug: 'developers/installer', ext: 'md', type: 'reference' },
  { src: 'dev/admin-api.md', slug: 'developers/admin-api', ext: 'md', type: 'reference' },
  { src: 'integrations.md', slug: 'developers/integrations', ext: 'md', type: 'reference' },
  { src: 'dev/helper.md', slug: 'developers/helper', ext: 'md', type: 'explanation' },
  { src: 'notifications.md', slug: 'developers/notifications', ext: 'md', type: 'reference', generated: true },
  { src: 'dev/egress.md', slug: 'developers/egress', ext: 'md', type: 'explanation' },
  { src: 'dev/choices.md', slug: 'developers/choices', ext: 'md', type: 'explanation' },
  { src: 'dev/segments.md', slug: 'developers/segments', ext: 'md', type: 'explanation' },
  { src: 'BACKLOG.md', slug: 'developers/backlog', ext: 'md', type: 'reference' },
  { src: 'decisions/index.md', slug: 'decisions/index', ext: 'md', type: 'reference' },
  ...decisions.map((f): Doc => ({ src: `decisions/${f}`, slug: `decisions/${f.replace(/\.md$/, '')}`, ext: 'md', type: 'decision' })),
];
const bySrc = new Map(docs.map((d) => [d.src, d]));
const urlOf = (d: Doc) => '/docs/' + d.slug.replace(/\/index$/, '');

const clean = (s: string) => s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();

function convert(d: Doc): string {
  let body = readFileSync(join(docsRoot, d.src), 'utf8');
  // A page may carry its own front matter (the decision pages do). Read the title from it and keep it out of the body.
  const fm = body.match(/^---\n([\s\S]*?)\n---\n+/);
  const fmTitle = fm?.[1].match(/^title:\s*"?(.+?)"?\s*$/m)?.[1];
  if (fm) body = body.slice(fm[0].length);
  const h1 = body.match(/^# (.+)$/m);
  const title = d.slug === 'user/index' ? 'User guide' : fmTitle ?? (h1 ? clean(h1[1]) : d.slug);
  body = body.replace(/^# .+\n+/m, '');
  const para = body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^(#|<|[-*>|]|\d+\.|```)/.test(p)) ?? '';
  let description = clean(para);
  if (d.src.startsWith('decisions/') && para) {
    // The summary is shown once, as the subtitle under the title, in full.
    body = body.replace(para, '').replace(/^\s+/, '');
  } else if (description.length > 160) description = description.slice(0, 157).replace(/\s+\S*$/, '') + '...';

  if (d.ext === 'mdx') {
    body = body.replace(/<picture>\s*<source[^>]*srcset="\.\.\/images\/admin\/([^"]+)"[^>]*>\s*<img src="\.\.\/images\/admin\/([^"]+)" alt="([^"]*)"(?: width="(\d+)")?[^>]*>\s*<\/picture>/g,
      (_m, dark, light, alt, w) => `<Pic light="${light}" dark="${dark}" alt=${JSON.stringify(alt)}${w ? ` width={${w}}` : ''} />`);
  }
  // Links to other markdown pages: inside the site when the page is published, else GitHub.
  body = body.replace(/\]\(([^)\s]+?)(#[^)\s]*)?\)/g, (m, target: string, hash = '') => {
    if (/^(https?:|mailto:|#)/.test(target)) return m;
    const abs = resolve(dirname(join(docsRoot, d.src)), target);
    const rel = relative(docsRoot, abs);
    const hit = bySrc.get(rel);
    if (hit) return `](${urlOf(hit)}${hash})`;
    return `](${GH}/${rel}${hash})`;
  });
  // The one shot of the admin page in the dev docs, if any, falls back to GitHub through the rule above.
  const esc = d.ext === 'mdx' ? body : body;
  d.title = title; d.description = description;
  return `---\ntitle: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\n---\n\n${esc}`;
}

for (const d of docs) d.audience ??= 'developer';

// Publish rule and gate: the org standards core's docs gate (docs/.docs-gate-baseline.json holds the debt).
// A file with no front matter is a log, plan or note and is never published; a half front matter stops the sync.
for (const d of docs) {
  const fm = readFileSync(join(docsRoot, d.src), 'utf8').match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
  if (!/^type:/m.test(fm) || !/^audience:/m.test(fm)) { console.error(`${d.src}: front matter needs both type and audience before it can be published.`); process.exit(1); }
}
const stdRepo = resolve(process.env.MAIPAI_STANDARDS_DIR ?? join(repoRoot, '..', '.github'));
const tagged = existsSync(join(stdRepo, 'standards/bin/ensure-tag.sh')) ? spawnSync('bash', [join(stdRepo, 'standards/bin/ensure-tag.sh'), STD_TAG], { encoding: 'utf8' }) : null;
const gate = tagged && tagged.status === 0 ? join(tagged.stdout.trim().split('\n').pop()!, 'standards/bin/docs-gate.ts') : '';
if (gate && existsSync(gate)) {
  for (const args of [[repoRoot], ['--publishable', ...docs.map((d) => join(docsRoot, d.src))]]) {
    if (spawnSync('bun', [gate, ...args], { stdio: 'inherit' }).status !== 0) { console.error('docs gate failed. Fix the pages listed above, then run the sync again.'); process.exit(1); }
  }
} else {
  const msg = `docs gate not available: ${STD_TAG} was not found through ${stdRepo} (set MAIPAI_STANDARDS_DIR to a getmaipai/.github checkout).`;
  if (requireGate) { console.error(`${msg} --require-gate is set, so the sync stops.`); process.exit(1); }
  console.warn(`WARNING: ${msg} Local build continues; publishing needs the gate.`);
}

for (const d of docs) {
  const file = join(out, `${d.slug}.${d.ext}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, convert(d));
}

const meta = (dir: string, title: string, pages: string[]) => {
  mkdirSync(join(out, dir), { recursive: true });
  writeFileSync(join(out, dir, 'meta.json'), JSON.stringify({ title, pages }, null, 2) + '\n');
};
meta('user', 'User guide', ['index', 'install', 'sign-in', 'features-and-models', 'admin-page', 'helper', 'app-keys', 'update-and-go-back', 'network-routes', 'privacy', 'fix-a-problem']);
meta('developers', 'Developer guide', ['how-it-works', 'components', 'installer', 'admin-api', 'integrations', 'helper', 'notifications', 'egress', 'choices', 'segments', 'backlog']);
meta('decisions', 'Decisions', ['index', ...decisions.map((f) => f.replace(/\.md$/, ''))]);
writeFileSync(join(out, 'meta.json'), JSON.stringify({ pages: ['index', 'user', 'developers', 'decisions'] }, null, 2) + '\n');

writeFileSync(join(out, 'index.mdx'), `---
title: MaiPai Stack documentation
description: Install, set up and manage your local AI, and keep it running.
---

<Pic light="overview-desktop-light.webp" dark="overview-desktop-dark.webp" alt="The Stack admin page Overview: status, version, memory, and one card per feature showing which model answers." width={720} />

Start with the user guide. It covers installing the Stack, signing in, choosing models and fixing a problem. The developer guide is for people who connect apps to the Stack or work on it.

<Cards>
  <Card title="Install the Stack" href="/docs/user/install">One command on a Mac with Apple silicon, about 10 minutes.</Card>
  <Card title="User guide" href="/docs/user">Sign in, choose features and models, update, and fix a problem.</Card>
  <Card title="Connect your apps" href="/docs/developers/integrations">The one local address your apps use, and what each call does.</Card>
  <Card title="Admin API" href="/docs/developers/admin-api">What the admin page calls, for scripts and tools.</Card>
  <Card title="How it works" href="/docs/developers/how-it-works">What the Stack does, what it leaves to Home, and why.</Card>
  <Card title="Decisions" href="/docs/decisions">One short page for each choice we made, with the reason.</Card>
</Cards>
`);

// Screenshots used by the user docs.
const imgOut = resolve('public/docs-img');
mkdirSync(imgOut, { recursive: true });
for (const f of readdirSync(join(docsRoot, 'images/admin'))) copyFileSync(join(docsRoot, 'images/admin', f), join(imgOut, f));
console.log(`Wrote ${docs.length + 1} doc pages.`);
