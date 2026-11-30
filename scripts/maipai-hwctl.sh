#!/bin/bash
# maipai-hwctl: the one root helper the Stack uses to change hardware (HW-CARE-01). Installed as /usr/local/sbin/maipai-hwctl by
# scripts/install-hwctl.sh with a sudoers rule that lets the Stack's user run only this file. It accepts a fixed list of verbs and
# checks every value; anything else exits 2. Output is one plain sentence on failure.
set -u
EC=/sys/devices/platform/msi-ec
PAD=/opt/razer-coolingpad-linux
die() { echo "$1"; exit "${2:-1}"; }
verb="${1:-}"; shift || true
case "$verb" in
  msi-ec)
    key="${1:-}"; val="${2:-}"
    case "$key:$val" in
      cooler_boost:on|cooler_boost:off|fan_mode:auto|fan_mode:basic|fan_mode:advanced|shift_mode:turbo|shift_mode:eco|shift_mode:comfort|shift_mode:sport) ;;
      *) die "msi-ec: $key=$val is not allowed" 2 ;;
    esac
    [ -w "$EC/$key" ] || die "msi-ec: $key is not available on this laptop"
    echo "$val" > "$EC/$key" || die "msi-ec: the laptop refused $key=$val"
    logger -t maipai-hwctl "msi-ec $key=$val"
    ;;
  gpu-power-limit)
    idx="${1:-}"; watts="${2:-}"
    [[ "$idx" =~ ^[0-9]{1,2}$ && "$watts" =~ ^[0-9]{1,3}$ ]] || die "gpu-power-limit: bad arguments" 2
    # The card's own limits decide the bounds, never this script.
    read -r lo hi < <(nvidia-smi -i "$idx" --query-gpu=power.min_limit,power.max_limit --format=csv,noheader,nounits | tr -d ',' | awk '{printf "%d %d\n", $1, $2}')
    [ -n "${lo:-}" ] && [ "$watts" -ge "$lo" ] && [ "$watts" -le "$hi" ] || die "gpu-power-limit: $watts W is outside the card's $lo to $hi W" 2
    nvidia-smi -i "$idx" -pl "$watts" >/dev/null || die "gpu-power-limit: the card refused $watts W"
    logger -t maipai-hwctl "gpu $idx power limit $watts W"
    ;;
  pad)
    v="${1:-}"
    case "$v" in
      auto) systemctl start razer-coolingpad ;;
      30|50|70|100)
        rpm=$(( 500 + (3200 - 500) * v / 100 ))
        systemctl stop razer-coolingpad
        "$PAD/venv/bin/python3" "$PAD/razer-coolingpad-fancurve.py" --set-rpm "$rpm" >/dev/null 2>&1 || { systemctl start razer-coolingpad; die "pad: the pad did not accept $rpm rpm"; }
        ;;
      *) die "pad: $v is not allowed" 2 ;;
    esac
    logger -t maipai-hwctl "pad $v"
    ;;
  *) die "unknown verb" 2 ;;
esac
