# The coding component

Type: dev reference. Summary: `scripts/coding-component/install.sh <dest> <bun>` installs the Codex and Claude Code adapters, the codex program, the sandbox tool and gitleaks. MaiPai Home's installer runs it on every upgrade and points Home at the folder.

- **Pins.** `scripts/coding-component/package.json` and `bun.lock` hold the package versions and integrity hashes; `install.sh` holds the gitleaks version and its checksum for each computer.
- **Layout.** `<dest>/node_modules/.bin/{codex,codex-acp,claude-agent-acp,srt}`, `<dest>/bin/gitleaks`, and `<dest>/bin/node`, a link to the given Bun, because a hub has no Node.
- **No sign-in.** Nothing here reads or copies a login. Each person signs in from Home into their own folder.
- **Failure.** A failed download or checksum leaves the old folder as it was and exits 1.
- **To move a pin.** Edit `package.json`, run `bun install` in that folder to rewrite `bun.lock`, and match the versions Home's adapter pins expect (`backend/src/lib/codingAcp.ts` and `codingFence.ts` in MaiPai Home).
