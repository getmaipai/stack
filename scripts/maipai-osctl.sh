#!/bin/bash
# maipai-osctl: the one root helper the Stack uses for operating system updates on Debian and Ubuntu (OS-UPDATES-01). Installed as
# /usr/local/sbin/maipai-osctl by scripts/install-osctl.sh with a sudoers rule for this file only. Two verbs, no arguments, no reboot.
set -u
verb="${1:-}"
exec 9>/run/maipai-osctl.lock; flock -n 9 || { echo "Another update is already running."; exit 3; }
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
case "$verb" in
  refresh) logger -t maipai-osctl "apt-get update"; apt-get update 2>&1 | tail -n 5 ;;
  upgrade)
    logger -t maipai-osctl "apt-get upgrade"
    apt-get -y -o Dpkg::Options::=--force-confold -o Dpkg::Options::=--force-confdef upgrade 2>&1 | tail -n 12
    exit "${PIPESTATUS[0]}" ;;
  *) echo "unknown verb"; exit 2 ;;
esac
