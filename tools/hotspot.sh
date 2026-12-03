#!/usr/bin/env bash
# Simple NetworkManager hotspot starter used for default values in the GUI.
# Values are loaded from tools/hotspot_defaults.env so the last-used IFACE/SSID/PASSWORD
# are reused automatically.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULTS_FILE="$SCRIPT_DIR/hotspot_defaults.env"

if [[ -r "$DEFAULTS_FILE" ]]; then
  set +u
  # shellcheck disable=SC1090
  source "$DEFAULTS_FILE"
  set -u
fi

IFACE="${IFACE:-}"
SSID="${SSID:-}"
PASSWORD="${PASSWORD:-}"

if [[ -z "$IFACE" || -z "$SSID" || -z "$PASSWORD" ]]; then
  echo "[hotspot] Set IFACE/SSID/PASSWORD in $DEFAULTS_FILE before running." >&2
  exit 2
fi

nmcli device wifi hotspot \
  ifname "$IFACE" \
  ssid "$SSID" \
  password "$PASSWORD"
