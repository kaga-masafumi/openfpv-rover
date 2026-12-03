#!/usr/bin/env bash
# Toggle interface power saving without changing country, channel or transmit power.
set -euo pipefail

if [[ $# -ne 2 || "$1" != "--iface" || -z "$2" || "$2" == -* ]]; then
    echo "Usage: $0 --iface <wifi-iface>" >&2
    exit 2
fi

iw dev "$2" set power_save off
