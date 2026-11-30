<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/getmaipai/.github/main/brand/maipai-stack-logo-dark.png">
    <img src="https://raw.githubusercontent.com/getmaipai/.github/main/brand/maipai-stack-logo-light.png" alt="MaiPai Stack" width="320">
  </picture>
</p>

<h3 align="center">Local AI without the homework.</h3>

<p align="center">Install, set up and manage your local AI from one place, then let the Stack keep it running.</p>

<p align="center">
  <a href="https://getmaipai.github.io/stack/"><b>Website</b></a> ·
  <a href="https://getmaipai.github.io/stack/docs">Docs</a> ·
  <a href="#install">Install</a> ·
  <a href="https://getmaipai.github.io/home/">MaiPai Home</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/admin/overview-desktop-dark.webp">
    <img src="docs/images/admin/overview-desktop-light.webp" alt="The admin page Overview: status, version, memory, and one card per feature showing which model answers." width="640">
  </picture>
</p>

- **One place to install and manage.** A single installer and admin page set up your AI engines and models, sized to your computer's memory (16 to 128 GB).
- **We keep it running.** The Stack watches your system and your AI, loads only what fits, and explains any problem in plain words with a one-button fix.
- **One address for every app.** Your apps connect to one local address, so you can swap engines and models without changing them. Other programs can use it with a key you make on the admin page.
- **Updates you click.** The Stack tells you when a newer Stack, engine or model list exists. Update with one click, or go back. Nothing installs on its own.
- **Care for the computer.** See temperatures, fans, graphics cards and waiting system updates. On Linux the Stack can also hold fan and power settings and install updates, but only if you switch that on.

Nothing you ask or answer leaves your computer. The Stack checks GitHub for new releases by default, which you can turn off, and downloads the models you choose. [See every feature](https://getmaipai.github.io/stack/features) or [read the docs](https://getmaipai.github.io/stack/docs).

## Install

On a Mac with Apple silicon, or a Linux computer with a 64-bit Intel or AMD processor, open Terminal and run:

```bash
curl -fsSL https://github.com/getmaipai/stack/releases/latest/download/install.sh | bash
```

Then open `http://127.0.0.1:8770/admin/` and enter the one-time setup code the installer shows. Steps: [docs/user/install.md](docs/user/install.md). Current release: v0.2.6. Windows is not supported.

## Documentation

- [User docs](docs/user/index.md): install, sign in, choose features and models, update, fix a problem, privacy.
- [Developer docs](docs/dev.md): the design record, plus the [admin API](docs/dev/admin-api.md), the [Helper](docs/dev/helper.md) and the [installer](docs/dev/installer.md).
- [Integration contract](docs/integrations.md) for Home and Bot, and [what is pinned today](docs/components.md).
- Found a bug? Open an issue on this repo.

## How it was built

MaiPai Stack was built with the help of AI. All code is tested and scanned before release.

<details>
<summary>Legal notice</summary>

MaiPai is open-source software for personal, self-hosted, non-commercial use by you and your household. It is not affiliated with, endorsed by, or sponsored by any platform it can connect to. All product names and trademarks belong to their respective owners. You are responsible for complying with the terms and laws that apply to you and the services you access.

</details>

Licensed under [AGPL-3.0](LICENSE).
