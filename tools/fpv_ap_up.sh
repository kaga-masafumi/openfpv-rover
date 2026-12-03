#!/usr/bin/env bash
# Bring up the long-range AP profile (created by fpv_ap_setup.sh).
# Usage: sudo bash tools/fpv_ap_up.sh --iface wlan0 [--name fpv-ap]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULTS_FILE="$SCRIPT_DIR/hotspot_defaults.env"

CON_NAME="fpv-ap"
IFACE=""

load_defaults() {
  if [[ -r "$DEFAULTS_FILE" ]]; then
    set +u
    # shellcheck disable=SC1090
    source "$DEFAULTS_FILE"
    set -u
    IFACE="${IFACE:-}"
  fi
}

auto_iface() {
  nmcli -t -f DEVICE,TYPE device status 2>/dev/null | awk -F: '$2=="wifi"{print $1; exit}'
}

load_defaults

while [[ $# -gt 0 ]]; do
  case "$1" in
    --iface) IFACE="$2"; shift 2 ;;
    --name) CON_NAME="$2"; shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$IFACE" ]]; then
  IFACE="$(auto_iface)"
fi

if [[ -z "$IFACE" ]]; then
  echo "Usage: $0 --iface <wifi-iface> [--name fpv-ap]" >&2
  echo "       (or set IFACE in $DEFAULTS_FILE)" >&2
  exit 2
fi

if ! nmcli -t -f NAME connection show | grep -Fxq "$CON_NAME"; then
  echo "[fpv-ap] Connection '$CON_NAME' not found. Run fpv_ap_setup.sh first." >&2
  exit 1
fi

echo "[fpv-ap] Binding '$CON_NAME' to iface '$IFACE'..."
nmcli connection modify "$CON_NAME" connection.interface-name "$IFACE"

echo "[fpv-ap] Bringing up '$CON_NAME' on '$IFACE'..."
nmcli connection up "$CON_NAME" ifname "$IFACE" || {
  echo "[fpv-ap] Failed to bring up connection. Verify it exists and the iface supports AP mode." >&2
  exit 1
}

echo "[fpv-ap] Active. Current device status:"
nmcli -f DEVICE,TYPE,STATE,CONNECTION device | sed -n '1,200p'
