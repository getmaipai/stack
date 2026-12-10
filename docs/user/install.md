---
type: how-to
audience: user
---

# Install the Stack

You install the Stack with one script. It downloads one file, checks it, starts the Stack, and tells you where to go next. It takes about 5 minutes.

## What you need

- A Mac with Apple silicon, or a Linux computer with an Intel or AMD 64-bit processor. Windows is not supported.
- [Bun](https://bun.sh), which the voice engine needs.
- On Linux, a user account that can run `systemd --user` services. The Stack runs as that account, not as root.

## Install

1. Open Terminal.
2. Run this:

```
curl -fsSL https://github.com/getmaipai/stack/releases/latest/download/install.sh | bash
```

The script downloads two files from the release: `SHA256SUMS` and the Stack's `.tar.gz`. It checks the checksum before it unpacks anything. If the checksum does not match, nothing is installed.

To install a different release, download its `install.sh` and add `--tag <release name>`.

The script picks the build for your computer. Each release has one for the Mac (Apple silicon) and one for Linux (64-bit Intel or AMD). If your computer has none, it stops and says so before it changes anything.

When it finishes, it prints the admin page address and where the setup code is. The address is `http://127.0.0.1:8770/admin/`. The Stack starts by itself when you sign in, through launchd on a Mac and `systemd --user` on Linux.

Next: [sign in for the first time](sign-in.md).

## Where things go

The Stack lives in `~/.maipai-stack`. Your data (models, settings, keys) is in `~/.maipai-stack/data`. Updating or going back never touches that folder.

To use another folder or port, add `--prefix <folder>` or `--port <number>` to the command.

## Later updates

After the install, you update from the admin page with one click. See [Update, and go back](update-and-go-back.md). The Stack checks for new releases by itself and only tells you. It never installs one without your click.

## Make a release yourself

Most people should use the published release above. To build your own, this makes the two release files, the build and its checksum list, in `release/`. It does not publish anything.

```
bash scripts/release-stack.sh v0.1.0
```

Then put them in a folder named for the release, and point the installer at the parent folder:

```
mkdir -p ~/stack-site/v0.1.0
cp release/* ~/stack-site/v0.1.0/
STACK_RELEASE_BASE_URL=file://$HOME/stack-site bash scripts/install.sh install --tag v0.1.0
```

Making a release compiles the Stack, so it needs the sibling folders `getmaipai/commons` and `getmaipai/.github` next to the Stack folder. The [installer notes](../dev/installer.md) list everything.

## Check it, or take it off

```
bash ~/.maipai-stack/install.sh status
bash ~/.maipai-stack/install.sh uninstall
```

`uninstall` removes the Stack and keeps your data. Add `--remove-data` to delete the data too. That cannot be undone.

## Still need help?

Read [If something is not working](fix-a-problem.md).
