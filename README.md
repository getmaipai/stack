<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/getmaipai/.github/main/brand/maipai-stack-logo-dark.png">
    <img src="https://raw.githubusercontent.com/getmaipai/.github/main/brand/maipai-stack-logo-light.png" alt="MaiPai Stack" width="320">
  </picture>
</p>

<h3 align="center">Local AI without the homework.</h3>

<p align="center">One address for all your AI on your own computer. It picks the engine for each job and fits everything in your memory.</p>

<p align="center">
  <a href="https://getmaipai.github.io/stack/"><b>Website</b></a> ·
  <a href="docs/user/index.md">Docs</a> ·
  <a href="#install">Install</a> ·
  <a href="https://getmaipai.github.io/home/">MaiPai Home</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/admin/overview-desktop-dark.webp">
    <img src="docs/images/admin/overview-desktop-light.webp" alt="The admin page Overview: status, version, memory, and one card per feature showing which model answers." width="640">
  </picture>
</p>

- **Matched to your Mac.** Pick 16, 32, 64 or 128 GB and get a ready-made setup.
- **Hard to break.** A memory guard loads only what fits, and Health gives each problem a one-button fix.
- **Works with your apps.** It speaks the OpenAI format on one local address.

Nothing leaves your computer unless you turn on an update check or download a model. [See every feature](https://getmaipai.github.io/stack/features) or [read the user docs](docs/user/index.md).

## Install

On a Mac with Apple silicon, open Terminal and run:

```bash
curl -fsSL https://github.com/getmaipai/stack/releases/latest/download/install.sh | bash
```

Then open `http://127.0.0.1:8770/admin/` and enter the one-time setup code the installer shows. Steps: [docs/user/install.md](docs/user/install.md). Early release (v0.1.0): macOS on Apple silicon is tested, Linux is not, Windows is not supported.

## Documentation

- [User docs](docs/user/index.md): install, sign in, choose features and models, update, fix a problem, privacy.
- [Developer docs](docs/dev.md): the design record, plus the [admin API](docs/dev/admin-api.md), the [Helper](docs/dev/helper.md) and the [installer](docs/dev/installer.md).
- [Integration contract](docs/integrations.md) for Home and Bot, and [what is pinned today](docs/components.md).
- Found a bug? Open an issue on this repo.

## Development

This repo is one Bun daemon (`backend/`) and the admin page (`admin-ui/`). `scripts/check.sh` is the gate and needs sibling checkouts of `getmaipai/.github` and `getmaipai/commons`. `bash scripts/make-admin-screenshots.sh` regenerates the screenshots in `docs/images/admin/`. Standards live in [getmaipai/.github](https://github.com/getmaipai/.github).

---

MaiPai is open-source software for personal, self-hosted, non-commercial
use by you and your household. It is not affiliated with, endorsed by, or
sponsored by any platform it can connect to. All product names and
trademarks belong to their respective owners. You are responsible for
complying with the terms and laws that apply to you and the services you
access.

The models the Stack downloads are made by third parties and chosen by
you. What they produce can be wrong, offensive, or harmful, and is not
medical, legal, or professional advice. You are responsible for how you
use it.

Licensed under [AGPL-3.0](LICENSE).
