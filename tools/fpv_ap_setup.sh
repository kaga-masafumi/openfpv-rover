#!/usr/bin/env bash
# Create or update a NetworkManager AP profile tuned for long range (2.4GHz/CH1/20MHz).
#
# Usage:
#   sudo bash tools/fpv_ap_setup.sh --iface <wifi-iface> \
#       --ssid <ssid> --password <psk> [--name fpv-ap]
#
# Notes:
# - Keeps using NetworkManager (nmcli). No hostapd required.
# - Idempotent: re-running updates the existing connection.
# - Leaves IPv4 as shared and pins 10.42.0.1/24 for predictable target IPs.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULTS_FILE="$SCRIPT_DIR/hotspot_defaults.env"

CON_NAME="fpv-ap"
IFACE=""
SSID=""
PASSWORD=""

load_defaults() {
  if [[ -r "$DEFAULTS_FILE" ]]; then
    set +u
    # shellcheck disable=SC1090
    source "$DEFAULTS_FILE"
    set -u
    IFACE="${IFACE:-}"
    SSID="${SSID:-}"
    PASSWORD="${PASSWORD:-}"
  fi
}

load_defaults

while [[ $# -gt 0 ]]; do
  case "$1" in
    --iface)
      IFACE="$2"; shift 2 ;;
    --ssid)
      SSID="$2"; shift 2 ;;
    --password|--psk)
      PASSWORD="$2"; shift 2 ;;
    --name)
      CON_NAME="$2"; shift 2 ;;
    *)
      echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done

if [[ -z "$IFACE" || -z "$SSID" || -z "$PASSWORD" ]]; then
  echo "Usage: $0 --iface <wifi-iface> --ssid <name> --password <psk> [--name fpv-ap]" >&2
  echo "       (or set defaults in $DEFAULTS_FILE)" >&2
  exit 2
fi

echo "[fpv-ap] Prepare profile '$CON_NAME' on iface '$IFACE' (2.4GHz ch1 20MHz)"

# Create if missing
if nmcli -t -f NAME connection show | grep -Fxq "$CON_NAME"; then
  echo "[fpv-ap] Connection exists. Updating settings..."
else
  echo "[fpv-ap] Creating new connection..."
  nmcli connection add type wifi ifname "$IFACE" con-name "$CON_NAME" ssid "$SSID"
fi

echo "[fpv-ap] Binding profile to iface '$IFACE' (refreshing old profiles if needed)..."
nmcli connection modify "$CON_NAME" connection.interface-name "$IFACE"

# Common settings for long range/stability
nmcli connection modify "$CON_NAME" \
  802-11-wireless.mode ap \
  802-11-wireless.band bg \
  802-11-wireless.channel 1 \
  wifi-sec.key-mgmt wpa-psk \
  wifi-sec.psk "$PASSWORD" \
  ipv4.method shared \
  ipv6.method ignore \
  ipv4.addresses 10.42.0.1/24

# Older NetworkManager releases don't expose channel-width. Try it but ignore failure.
if output=$(nmcli connection modify "$CON_NAME" 802-11-wireless.channel-width 20mhz 2>&1); then
  echo "[fpv-ap] Channel width pinned to 20MHz."
else
  echo "[fpv-ap] channel-width property unsupported on this NetworkManager (continuing)." >&2
  echo "$output" >&2
fi

echo "[fpv-ap] Profile updated. You can start it with:\n  sudo nmcli connection up '$CON_NAME' ifname '$IFACE'"
