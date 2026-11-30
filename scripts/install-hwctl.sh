#!/bin/bash
# Installs the root helper and the sudoers rule for the user that runs the Stack (HW-CARE-01). Run once on the computer, with sudo:
#   sudo bash install-hwctl.sh <stack-user>
set -euo pipefail
user="${1:-${SUDO_USER:-}}"
[ -n "$user" ] && id "$user" >/dev/null 2>&1 || { echo "Give the name of the user that runs the Stack: sudo bash install-hwctl.sh <user>"; exit 1; }
src="$(cd "$(dirname "$0")" && pwd)/maipai-hwctl.sh"
install -o root -g root -m 0755 "$src" /usr/local/sbin/maipai-hwctl
rule="$user ALL=(root) NOPASSWD: /usr/local/sbin/maipai-hwctl"
printf '%s\n' "$rule" > /etc/sudoers.d/maipai-hwctl.tmp
visudo -cf /etc/sudoers.d/maipai-hwctl.tmp >/dev/null
chmod 0440 /etc/sudoers.d/maipai-hwctl.tmp
mv /etc/sudoers.d/maipai-hwctl.tmp /etc/sudoers.d/maipai-hwctl
echo "Installed /usr/local/sbin/maipai-hwctl for $user. The Stack can now change fans when Settings allow it."
