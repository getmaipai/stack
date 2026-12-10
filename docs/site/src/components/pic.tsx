import { withBase } from '@maipai/docs-kit';

// One admin-page screenshot with a light and a dark picture. Files are copied
// from docs/images/admin into public/docs-img by scripts/sync-docs.ts.
export function Pic({ light, dark, alt, width }: { light: string; dark: string; alt: string; width?: number }) {
  return (
    <picture>
      <source media="(prefers-color-scheme: dark)" srcSet={withBase(`/docs-img/${dark}`)} />
      <img src={withBase(`/docs-img/${light}`)} alt={alt} width={width} loading="lazy" />
    </picture>
  );
}
