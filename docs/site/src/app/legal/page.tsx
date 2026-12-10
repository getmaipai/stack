import { Footer, Kit, Nav } from '@maipai/docs-kit';
import { site } from '@/lib/site';

export const metadata = { title: `Legal notice: ${site.name}`, description: 'Personal use, no affiliation, trademarks and your responsibilities.' };

// Word for word from the org docs/TRADEMARKS.md. Do not reword it.
export default function Page() {
  return (
    <Kit product={site.product}>
      <Nav site={site} />
      <section>
        <div className="wrap" style={{ maxWidth: 820 }}>
          <div className="eyebrow">Legal notice</div>
          <h1 style={{ maxWidth: 'none' }}>Legal notice</h1>
          <p>
            MaiPai is open-source software for personal, self-hosted, non-commercial use by you and your household. It is not affiliated with, endorsed by, or sponsored by any platform it can connect to. All product names and trademarks belong to their respective owners. You are responsible for complying with the terms and laws that apply to you and the services you access.
          </p>
          <p>Code and documentation are licensed under AGPL-3.0.</p>
        </div>
      </section>
      <Footer site={site} />
    </Kit>
  );
}
