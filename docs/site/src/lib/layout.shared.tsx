import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import { withBase } from '@/kit/base';
import { site } from './site';

// Docs nav: same links as the landing nav. Fumadocs' own theme switch is the light/dark toggle.
export function baseOptions(): BaseLayoutProps {
  return {
    themeSwitch: { enabled: true },
    githubUrl: `https://github.com/${site.repo.user}/${site.repo.repo}`,
    links: [
      { text: 'Features', url: site.featuresHref },
      ...(site.extraLinks ?? []).map((l) => ({ text: l.text, url: l.href })),
      { text: 'Docs', url: site.docsHref },
      { text: site.sister.name, url: site.sister.href, external: true },
    ],
    nav: {
      url: '/',
      title: (
        <>
          <img src={withBase(site.logo.light)} alt={site.name} className="h-11 w-auto dark:hidden" />
          <img src={withBase(site.logo.dark)} alt={site.name} className="hidden h-11 w-auto dark:block" />
        </>
      ),
    },
  };
}
