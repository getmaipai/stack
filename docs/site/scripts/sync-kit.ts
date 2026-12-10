// Copies the pinned @maipai/docs-kit sources into .kit/ (git-ignored, regenerated every build).
// Why a build-time copy: bun links a `file:` dependency file by file from the kit's own folder, which
// Turbopack and tsc cannot follow. .kit/ is never edited and never committed; the pin stays in package.json.
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const pkg = join('node_modules', '@maipai', 'docs-kit');
if (!existsSync(join(pkg, 'src'))) {
  console.error('@maipai/docs-kit is not installed. Run bun install first.');
  process.exit(1);
}
rmSync('.kit', { recursive: true, force: true });
mkdirSync('.kit/scripts', { recursive: true });
cpSync(join(pkg, 'src'), '.kit/src', { recursive: true, dereference: true });
cpSync(join(pkg, 'scripts', 'check-no-stars.ts'), '.kit/scripts/check-no-stars.ts', { dereference: true });
console.log('Synced @maipai/docs-kit into .kit/');
