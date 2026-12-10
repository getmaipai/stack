import { Footer, Kit, Nav } from '@maipai/docs-kit';
import { site } from '@/lib/site';

export const metadata = { title: `About ${site.name}`, description: 'How this software was made: what AI did, how it is checked, and who is responsible.' };

// AI transparency page (org standard, user audience). Edit CHECKS to match this repo's docs/VERIFICATION.md.
const CHECKS = [
  'Automated tests cover the Stack, and every real failure becomes a test before it is fixed.',
  'The full check runs before a change lands: type checks, the tests, generated docs that must match the code, and a scan for secrets and personal data.',
  'Every documentation page is checked for structure, length and wording before it is published.',
  'A release is built from a clean copy and installed before it is published.',
  'Anything a person will see, such as the admin page, is opened and looked at before it ships.',
];

export default function Page() {
  return (
    <Kit product={site.product}>
      <Nav site={site} />
      <section>
        <div className="wrap" style={{ maxWidth: 820 }}>
          <div className="eyebrow">About</div>
          <h1 style={{ maxWidth: 'none' }}>How {site.name} was made.</h1>
          <p className="lead">AI helped write the code and the documentation. A person is responsible for what ships, and every change is checked before release.</p>
          <h2>What AI did</h2>
          <p>AI assistants wrote much of the Stack&rsquo;s code, its tests and these pages. They worked from written briefs and the project&rsquo;s own rules, and did not decide what the product is for.</p>
          <h2>How the work is checked</h2>
          <ul className="sq">{CHECKS.map((c) => <li key={c}><span>{c}</span></li>)}</ul>
          <h2>Who is responsible</h2>
          <p>Jesse Torres owns {site.name} and is responsible for every release. If something is wrong, <a href={`https://github.com/${site.repo.user}/${site.repo.repo}/issues`} style={{ textDecoration: 'underline' }}>open an issue</a>.</p>
        </div>
      </section>
      <Footer site={site} />
    </Kit>
  );
}
