# MaiPai Stack site

The public static site for MaiPai Stack: a landing page, a Features index, seven feature pages and a "Works with" page.
Design record: `getmaipai/home` `docs/design/readme-and-landing-pages-2026-11-28.md`.

- **Build:** `bun install`, then `bun run build`. The static export lands in `out/`. `bun run serve` previews it on port 3021.
- **Feature pages:** all seven come from `features.json` (the one source). Edit a line there, not in the page code.
- **Screenshots:** copied from `docs/images/admin/` into `public/screens/` at build time (git-ignored), so there is one copy.
- **No star counts:** the site shows no star count or star button, and the build fails if a source reads star data (`check-no-stars.ts` from the kit). No remote fonts, no analytics.
- **Publish gate:** `scripts/sync-docs.ts` runs the org docs gate (`std-v0.4.2`) and its publish check. A page needs `type:` and `audience:` front matter; a file with none is never published. `docs/.docs-gate-baseline.json` lists the older pages that still break a rule. Fix a page, then delete its entry.
- **What is published:** user guide, developer guide, and `docs/decisions/` (one short page per choice). The design log `docs/dev.md`, plans and bench notes are never published; the decision pages link to the log on GitHub.
- **Publishing is manual** (no workflow). Where the built site is hosted is not decided; set `DOCS_BASE_PATH` for a sub-path.
- **Claims:** each statement was checked against the Stack code or docs on 2026-11-28. Cut one that stops being true.
  No queue fairness between people, no retry of failed jobs and no job offload to a second computer exist, so the site does not say them.

## The kit

`@maipai/docs-kit` (tag `docs-kit-v0.2.3` in `getmaipai/commons`) holds the nav, footer, landing blocks and sponsor list. `scripts/sync-kit.ts` copies the pinned kit into `.kit/` at build time (git-ignored, never edited). To update, point the `file:` dependency in `package.json` at the new tag's worktree (`scripts/ensure-tag.sh docs-kit <tag>` in commons), then run `bun install --force`.
Nav: Features, Docs, Sponsor, View on GitHub. Footer: Works with, MaiPai Home, Legal notice, About. The About page is `src/app/about/page.tsx`; keep its checks list in step with `docs/VERIFICATION.md` in the org standards.
