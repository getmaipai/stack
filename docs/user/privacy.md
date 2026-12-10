---
type: explanation
audience: user
---

# What stays on your computer

Your chats, voice, pictures and settings stay on your computer. The Stack never sends them anywhere. It only reaches out for software: a check for new releases (on by default, and you can turn it off), and the downloads and updates you start.

## What stays

- Everything you ask the engines, and every answer.
- Your admin password. It is stored as a salted hash, never as the password.
- The Helper's questions and answers.
- The diagnostics zip. It has secrets removed, and the Stack never sends it. You choose whether to share it.

## What leaves, and when

| What | When | Who receives it |
|---|---|---|
| The update check | By default, at most every 12 hours, and when you click **Check now** | GitHub's public release information |
| A model or engine download | Only when you install one or apply an update | Hugging Face, or the host named in Settings, and GitHub |
| Building an engine's Python environment | When you install a feature that needs one | The Python Package Index |
| The Stack's own download | Only when you click **Update** on **Stack version**, or run the installer's `install` or `update` | GitHub, where the release lives |
| The list of computer updates | Only when you click **Check now** on **Computer updates** | Your Linux package mirrors (through `apt`), or Apple (through `softwareupdate`) |

## The update check

The check is on by default. It only tells you that something newer exists. It never downloads or installs anything on its own.

It makes plain reads of GitHub's public release information: one for the Stack's own release, one for the chat engine's, and the Catalog's engine and model lists. Each read is a single request for a public page. It sends no account, no identifier and no query. The only thing that says anything about you is the label `maipai-stack/` plus the version and your system type, for example `darwin-arm64` or `linux-x64`.

To turn it off, open **Settings** and switch off **Tell me when updates are available**. Then none of these requests are made, and **Stack version** says checking is off.

## Computer updates

**Computer updates** reads the list of waiting updates from your own computer. That read stays local. It only reaches out when you click **Check now**. On Linux the Stack asks `apt` to refresh its list, which talks to your Linux mirrors. On a Mac it runs Software Update's list command, which asks Apple. If you never click **Check now**, none of this happens. Nothing is installed unless you also switch on **Allow the Stack to install operating system updates** in Settings and click **Install**.

Each request carries a file name and a version, never anything about you.

The full list for your version is in the [integration notes](../integrations.md#the-privacy-rows).

## Who can open the admin page

Only this computer, unless you turn on **Admin page over Tailscale** in Settings. That adds your own Tailscale address, never your home network. The page always needs the password.

## Still need help?

Read [If something is not working](fix-a-problem.md).
