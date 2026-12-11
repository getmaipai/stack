import features from '../../features.json';
import type { Area, SiteConfig } from '@maipai/docs-kit/types';

const DOCS = 'https://github.com/getmaipai/stack/blob/main/docs';

export const site: SiteConfig = {
  product: 'stack',
  name: 'MaiPai Stack',
  repo: { user: 'getmaipai', repo: 'stack' },
  logo: { light: '/brand/maipai-stack-logo-light.png', dark: '/brand/maipai-stack-logo-dark.png' },
  footerLinks: [{ text: 'Works with', href: '/works-with' }, { text: 'MaiPai Home', href: 'https://getmaipai.github.io/home' }],
  docsHref: '/docs',
  featuresHref: '/features',
  getStartedHref: '/docs/user/install',
  sponsorHref: 'https://github.com/sponsors/JesseWebDotCom',
  privacyHref: '/docs/user/privacy',
  legalHref: '/legal',
  aboutHref: '/about',
};

export const docUrl = (doc: string) => `${DOCS}/${doc}`;
export const homeHref = 'https://getmaipai.github.io/home';
export const featuresBase = '/features';
export const areas: Area[] = features.areas.map((a) => ({ slug: a.slug, title: a.name, line: a.card, icon: a.icon }));
export { features };
