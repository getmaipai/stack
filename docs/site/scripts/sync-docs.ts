// Builds content/docs from the repo's own markdown (docs/user, a few docs/dev pages,
// the integration contract and the component list), so the site never holds a second copy.
// Generated files are git-ignored. Run: bun scripts/sync-docs.ts
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const docsRoot = resolve('..');           // <repo>/docs
const out = resolve('content/docs');
const GH = 'https://github.com/getmaipai/stack/blob/main/docs';
rmSync(out, { recursive: true, force: true });

type Doc = { src: string; slug: string; ext: 'mdx' | 'md'; title?: string; description?: string };
const user = readdirSync(join(docsRoot, 'user')).filter((f) => f.endsWith('.md')).sort();
const docs: Doc[] = [
  ...user.map((f): Doc => ({ src: `user/${f}`, slug: `user/${f === 'index.md' ? 'index' : f.replace(/\.md$/, '')}`, ext: 'mdx' })),
  { src: 'dev/installer.md', slug: 'developers/installer', ext: 'md' },
  { src: 'dev/admin-api.md', slug: 'developers/admin-api', ext: 'md' },
  { src: 'dev/helper.md', slug: 'developers/helper', ext: 'md' },
  { src: 'integrations.md', slug: 'developers/integrations', ext: 'md' },
  { src: 'components.md', slug: 'developers/components', ext: 'md' },
  { src: 'notifications.md', slug: 'developers/notifications', ext: 'md' },
  { src: 'dev/egress.md', slug: 'developers/egress', ext: 'md' },
  { src: 'dev/choices.md', slug: 'developers/choices', ext: 'md' },
  { src: 'dev/segments.md', slug: 'developers/segments', ext: 'md' },
  { src: 'dev.md', slug: 'developers/design-record', ext: 'md' },
  { src: 'BACKLOG.md', slug: 'developers/backlog', ext: 'md' },
];
const bySrc = new Map(docs.map((d) => [d.src, d]));
const urlOf = (d: Doc) => '/docs/' + d.slug.replace(/\/index$/, '');

const clean = (s: string) => s.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();

function convert(d: Doc): string {
  let body = readFileSync(join(docsRoot, d.src), 'utf8');
  const h1 = body.match(/^# (.+)$/m);
  const title = d.slug === 'user/index' ? 'User guide' : h1 ? clean(h1[1]) : d.slug;
  body = body.replace(/^# .+\n+/m, '');
  const para = body.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^(#|<|[-*>|]|\d+\.|```)/.test(p)) ?? '';
  let description = clean(para);
  if (description.length > 160) description = description.slice(0, 157).replace(/\s+\S*$/, '') + '...';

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

for (const d of docs) {
  const file = join(out, `${d.slug}.${d.ext}`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, convert(d));
}

const meta = (dir: string, title: string, pages: string[]) => {
  mkdirSync(join(out, dir), { recursive: true });
  writeFileSync(join(out, dir, 'meta.json'), JSON.stringify({ title, pages }, null, 2) + '\n');
};
meta('user', 'User guide', ['index', 'install', 'sign-in', 'features-and-models', 'admin-page', 'helper', 'app-keys', 'update-and-go-back', 'privacy', 'fix-a-problem']);
meta('developers', 'Developer guide', ['components', 'installer', 'admin-api', 'integrations', 'helper', 'notifications', 'egress', 'choices', 'segments', 'design-record', 'backlog']);
writeFileSync(join(out, 'meta.json'), JSON.stringify({ pages: ['index', 'user', 'developers'] }, null, 2) + '\n');

writeFileSync(join(out, 'index.mdx'), `---
title: MaiPai Stack documentation
description: Install, set up and manage your local AI, and keep it running.
---

Start with the user guide. It covers installing the Stack, signing in, choosing models and fixing a problem. The developer guide is for people who connect apps to the Stack or work on it.

<Cards>
  <Card title="Install the Stack" href="/docs/user/install">One command on a Mac with Apple silicon, about 10 minutes.</Card>
  <Card title="User guide" href="/docs/user">Sign in, choose features and models, update, and fix a problem.</Card>
  <Card title="Connect your apps" href="/docs/developers/integrations">The one local address your apps use, and what each call does.</Card>
  <Card title="Admin API" href="/docs/developers/admin-api">What the admin page calls, for scripts and tools.</Card>
</Cards>
`);

// Screenshots used by the user docs.
const imgOut = resolve('public/docs-img');
mkdirSync(imgOut, { recursive: true });
for (const f of readdirSync(join(docsRoot, 'images/admin'))) copyFileSync(join(docsRoot, 'images/admin', f), join(imgOut, f));
console.log(`Wrote ${docs.length + 1} doc pages.`);
