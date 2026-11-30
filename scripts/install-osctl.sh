#!/bin/bash
# Installs the operating system update helper and its sudoers rule (OS-UPDATES-01). Run once, with sudo:
#   sudo bash install-osctl.sh <stack-user>
set -euo pipefail
user="${1:-${SUDO_USER:-}}"
[ -n "$user" ] && id "$user" >/dev/null 2>&1 || { echo "Give the name of the user that runs the Stack: sudo bash install-osctl.sh <user>"; exit 1; }
src="$(cd "$(dirname "$0")" && pwd)/maipai-osctl.sh"
install -o root -g root -m 0755 "$src" /usr/local/sbin/maipai-osctl
printf '%s\n' "$user ALL=(root) NOPASSWD: /usr/local/sbin/maipai-osctl refresh, /usr/local/sbin/maipai-osctl upgrade" > /etc/sudoers.d/maipai-osctl.tmp
visudo -cf /etc/sudoers.d/maipai-osctl.tmp >/dev/null
chmod 0440 /etc/sudoers.d/maipai-osctl.tmp
mv /etc/sudoers.d/maipai-osctl.tmp /etc/sudoers.d/maipai-osctl
echo "Installed /usr/local/sbin/maipai-osctl for $user. The Stack can now refresh and apply operating system updates when Settings allow it."
