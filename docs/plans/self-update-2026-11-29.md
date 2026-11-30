# Stack self-update (2026-11-29)

**Verdict:** build it. A standalone Stack updates only engines and models today; the Stack's own binary needs `install.sh update --tag` by hand. One opt-in release check, one apply route that runs the installer's own `update`, one kit page.

## What it does

- **Check.** `POST /stack/v1/self-update/check` reads the latest public release of `getmaipai/stack` from GitHub (only when `stack.updates.enabled` is on, at most every 12 hours unless asked). It keeps the tag and its date. `GET /stack/v1/self-update` answers "installed X, available Y, last checked at T, go back".
- **Apply.** `POST /stack/v1/self-update/apply {tag}` runs `<prefix>/install.sh update --tag <tag>` in a process that outlives the Stack (a transient `systemd-run --user` unit on Linux, a new session on macOS). That script already downloads, verifies the checksum, unpacks to `releases/<tag>`, swaps `current`, keeps `previous`, restarts through the service manager, waits for `/healthz` and points `current` back if the new build does not answer. There is no second copy of that logic in TypeScript. `data/` is never touched.
- **Go back.** `POST /stack/v1/self-update/rollback` runs `install.sh rollback`.
- **Only for a standalone install.** The Stack finds its prefix from its own binary path (`<prefix>/releases/<tag>/`, with `install.sh` beside `current`). A Stack placed by Home's installer or run from source reports `managed: false` and refuses to apply.
- **Result.** The helper writes its output and exit code under `<prefix>/.self-update/`; the restarted Stack reads them, so the page shows "updated", or "failed and went back to X" with the reason.
- **Tag rules.** `v` plus digits, only letters, digits, dots, dashes and underscores; apply takes only the tag the check recorded as newer.

## Screen

Copies `StackLicences` (a client with `read` and actions, one card, kit tokens only): `StackSelfUpdate` in `commons/ui` `src/stack/`, client part `StackSelfUpdateClient` on `StackClient`. Added to `commons/spec/stack/screens.json` under Updates so Stack admin and Home draw the same card. Home mounts it with its existing forwarding of `/stack/v1/*`; Home gets no record or list of its own.

## New outbound endpoint

`stack-release-check`: one `GET https://api.github.com/repos/getmaipai/stack/releases/latest`, `User-Agent: maipai-stack/<version> (<os>-<arch>)`, nothing else sent. Setting `stack.updates.enabled`. Declared in `lib/privacy.ts`, `docs/integrations.md` and guarded by `tests/privacyRows.test.ts`. The download itself (`github.com/getmaipai/stack/releases/download/...`) is run by `install.sh` and is listed in the same row.

## Release assets

`release-stack.sh` builds linux-x64 and darwin-arm64 (`bun build --compile --target`). Publishing stays the owner's call; steps in `docs/dev/installer.md`.
