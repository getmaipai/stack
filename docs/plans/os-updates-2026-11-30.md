# Operating system updates (OS-UPDATES-01), 2026-11-30

Owner decision (Jesse, in chat 2026-11-30): the Stack knows and shows the computer's operating system updates and gives a
way to apply them. Linux and macOS both. Read-only by default. A privilege grant or a restart is always asked first.

## What it is

`backend/src/osupdates/`: one provider per platform behind one interface (`read`, `refreshList`, `apply`), reusing the
hardware-care environment (`care/env.ts`) so tests fake files and commands.

| Platform | Reads (no root, no network) | Check now | Apply |
|---|---|---|---|
| Linux, apt | `apt-get -s upgrade` (what would be installed, which are `-security`), `/var/run/reboot-required` and `.pkgs`, the age of apt's last list refresh | helper verb `refresh` runs `apt-get update` | helper verb `upgrade` runs `apt-get upgrade` (never `dist-upgrade`, never a reboot) |
| macOS | nothing local: `softwareupdate -l` asks Apple, so it runs only on Check now | `softwareupdate -l` (no root) | not offered: installing restarts the Mac, so the page says to use System Settings |
| anything else | nothing | nothing | nothing; "not available on this computer" with the reason |

## Safety

1. Reading is local and free. The only network use is Check now (apt's own mirrors, or Apple) and it is a privacy row.
2. Applying needs the setting `stack.osupdates.apply` (off by default), the root helper and a click with a confirm.
3. The helper is `scripts/maipai-osctl.sh`, installed as `/usr/local/sbin/maipai-osctl` with a sudoers rule for that one file.
   Two verbs only (`refresh`, `upgrade`), no arguments, no reboot verb, a lock so two never run, `needrestart` kept quiet
   (`NEEDRESTART_MODE=l`), configuration files kept (`--force-confold`).
4. Never an automatic reboot. The page says "restart needed" and, only when `stack.admin.allow_reboot` is on, offers the
   existing `POST /stack/v1/admin/host/reboot` as a separate click.

## Routes (`/stack/v1/os-updates`)

`GET /` state; `POST /check`; `POST /apply`; `GET /history` (last 20 runs, kept in the Stack's database).

## Screen

Kit page `StackOsUpdatesPage` in `commons/ui` `src/stack/`, copying `StackSelfUpdate` (one card, a confirm step, a status line
while a run goes). Registered as `os-updates` (tab maintain) in `commons/spec/stack/screens.json`. The Overview "This computer"
card gets a line: "N updates (M security), restart needed".
