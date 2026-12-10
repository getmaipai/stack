---
type: reference
audience: developer
---

# The installer and the release flow

Two scripts, both in `scripts/` (ADMIN-10): `release-stack.sh` makes a release, `install.sh` installs, updates, rolls back and removes it. Neither tags, pushes or publishes anything. The first release, v0.1.0, was published on GitHub with the tarball, `SHA256SUMS` and `install.sh` attached. Home's own installer is a separate path, described in [integrations.md](../integrations.md#install-and-service-hand-off); this is for a Stack with no Home.

## Make a release

```
bash scripts/release-stack.sh v0.1.0
```

The tag must look like `v0.1.0` (letters, digits, dots, dashes and underscores only). The script runs `scripts/build-binary.sh` into a temporary folder (`SKIP_VERIFY=1` by default, since the live verify downloads models; run it by hand), then writes to `release/`:

- `maipai-stack-<tag>-<platform>-<arch>.tar.gz`, one folder inside holding the binary, `admin-ui/`, `migrations/`, `ort-wasm/`, `backend-src/` and a `VERSION` file.
- `SHA256SUMS`, one line per tarball. Lines for other platforms of the same tag are kept.
- `install.sh`, a copy of the installer.

`BUILD_DIR=<dir>` reuses an existing build and skips the compile. `RELEASE_DIR=<dir>` writes elsewhere. The build needs `bun`, and `scripts/build-binary.sh` expects the sibling `getmaipai/commons` checkout the backend's `file:` dependencies point at.

To publish, create a GitHub release for the tag on this repo and attach the tarball and `SHA256SUMS`. `install.sh` downloads from `https://github.com/getmaipai/stack/releases/download/<tag>/`. Set `STACK_RELEASE_BASE_URL` to use another host or a `file://` folder that holds `<tag>/SHA256SUMS` and the tarball.

## Install, update, roll back, remove

```
bash scripts/install.sh install --tag v0.1.0
bash ~/.maipai-stack/install.sh update --tag v0.2.0
bash ~/.maipai-stack/install.sh rollback
bash ~/.maipai-stack/install.sh status
bash ~/.maipai-stack/install.sh uninstall [--remove-data]
```

- **Download.** The only network use is `SHA256SUMS` and the tarball. The tarball's checksum is verified before anything is unpacked. `--sha256 <value>` pins it against a value you got elsewhere, which matters because the checksum list comes from the same host as the tarball.
- **Layout** under the prefix (default `~/.maipai-stack`, or `STACK_PREFIX`, or `--prefix`): `releases/<tag>/` holds one build each, `current` links to the running one, `previous` to the build before the last update, `data/` holds the Stack's data and is never touched by update or rollback.
- **Service.** `install` runs the binary's own `install-service`: a launchd agent `com.maipai.stack` on macOS, a `systemd --user` unit on Linux. The installer writes no unit. `STACK_SERVICE_LABEL` changes the label.
- **Update** points `previous` at the old build and `current` at the new one, restarts, and waits for `/healthz` for about 30 seconds. If it does not answer, `update` points `current` back, restarts, and exits with the reason. A passing update prunes every build except `current` and `previous`.
- **Rollback** swaps `current` and `previous`, so running it again returns.
- **First run.** After a healthy start the Stack writes `<data>/admin-setup-code` (mode 0600). `install` prints the admin address `http://127.0.0.1:<port>/admin/` and the file path.

Environment: `STACK_PREFIX`, `STACK_PORT` (default 8770), `STACK_RELEASE_BASE_URL`, `STACK_BUN_BIN` (the bun the stt worker runs through, found on `PATH` if unset), `STACK_SERVICE_LABEL`.

## Tests and what is untried

`backend/tests/standaloneInstall.test.ts` drives the scripts against a fake build and a `file://` release folder. The real macOS run (install, `/admin/` answers 200, update, rollback, a bad tag, a tampered checksum, uninstall) was done in a scratch prefix and port. The Linux systemd path is untried on a Linux machine. `PINNED_TAG` in `install.sh` is `v0.1.0`, so the installer attached to a release installs that release with no `--tag`. Raise it in the commit you tag for each new release. There is no `stack update` command in the binary; the Stack's own update runs through the admin page (below).

## Updating from the admin page (SELF-UPDATE-01)

The **Stack version** screen (the `StackSelfUpdate` kit page, also drawn by Home) shows "installed X, available Y, last checked at T" and offers **Update**, **Check now** and **Go back**. Plan and decisions: [plans/self-update-2026-11-29.md](../plans/self-update-2026-11-29.md); routes: [integrations.md](../integrations.md) ("Stack self-update").

- **Check.** With `stack.updates.enabled` on, the Stack reads `https://api.github.com/repos/getmaipai/stack/releases/latest` (at most every 12 hours, or when asked). A release is offered only when it is a newer `vX.Y.Z`, not a draft or prerelease, and lists both `maipai-stack-<tag>-<platform>-<arch>.tar.gz` for this computer and `SHA256SUMS`. Checks are on by default (`stack.updates.enabled`); turn the setting off and none of these requests are made.
- **Apply.** The Stack runs `<prefix>/install.sh update --tag <tag>` itself (a transient `systemd-run --user` unit on Linux, a new session on macOS, so it survives the restart). That is the same script, with the same checksum check, swap, restart, `/healthz` wait and automatic go-back as above; there is no second copy of the logic. The helper's output and exit code go to `<prefix>/.self-update/`, which the restarted Stack reads to say "updated", or "did not start, so X is running again" with the reason.
- **Go back.** Runs `install.sh rollback`. Only the tag the last check found can be applied.
- **Only a standalone install.** The Stack must run from `<prefix>/releases/<tag>/` with `<prefix>/install.sh` beside `current`. A Stack Home placed, or one run from source, shows why it cannot update itself.
- **The installer updates itself.** Each release tarball carries its own `install.sh`; a passing update replaces `<prefix>/install.sh` with it. A Stack installed before that (v0.1.0) keeps its old copy until its first update, which is enough for that update.
- **Untried.** The Linux `systemd-run` path and the macOS detached start are covered by a fake build in `backend/tests/selfUpdate.test.ts` (real `install.sh`, `file://` releases, tampered checksum, bad tag, a build that never answers) but not yet by a real unit on a real machine.

## Publishing a release

`release-stack.sh` builds the computer it runs on and merges its `SHA256SUMS` line into the release folder, so a release for both supported computers (`linux-x64`, `darwin-arm64`) is two runs of the same tag:

```
bash scripts/release-stack.sh v0.2.0          # on the Mac (writes darwin-arm64)
RELEASE_DIR=<same folder> bash scripts/release-stack.sh v0.2.0   # on the Linux computer, with the Mac's files copied in first
```

The script lists any platform still missing. Cross-compiling from one machine is not done: the build ships `backend-src/` with native modules per platform. Raise `PINNED_TAG` in `install.sh` in the commit you tag, then create the GitHub release for the tag with the tarballs, `SHA256SUMS` and `install.sh` attached. The updater only offers a release that has the tarball for the asking computer and a `SHA256SUMS`, so publish all files at once. Publishing is the owner's call.
