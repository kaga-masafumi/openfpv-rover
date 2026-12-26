#!/usr/bin/env bash
set -euo pipefail
umask 077

if (( EUID != 0 )) || (( $# != 2 )); then
    printf 'Usage: sudo %s USB_WIFI_INTERFACE AP_IPV4_ADDRESS\n' "$0" >&2
    exit 2
fi
stage=$(cd -- "$(dirname -- "$0")/.." && pwd)
iface=$1
address=$2
config=/etc/openfpv-groundstation
install_dir=/opt/openfpv-groundstation
profile=openfpv-groundstation

if [[ ! $iface =~ ^[a-zA-Z0-9_.-]{1,15}$ ]] ||
   ! python3 - "$address" <<'PY_IP'
import ipaddress
import sys

address = ipaddress.IPv4Address(sys.argv[1])
private_ranges = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
sys.exit(not (address.packed[-1] == 1 and any(address in ipaddress.IPv4Network(net) for net in private_ranges)))
PY_IP
then
    printf 'Provide a valid wireless interface and an RFC 1918 AP address ending in .1.\n' >&2
    exit 2
fi
if [[ -e $config ]] || nmcli connection show id "$profile" >/dev/null 2>&1; then
    printf 'This host already has a ground-station configuration. Use the update instructions.\n' >&2
    exit 1
fi
for program in ip nmcli nft openssl python3 systemctl; do command -v "$program" >/dev/null; done
test -x "$stage/openfpv-groundstation"
test -f "$stage/ui/index.html"
test "$(nmcli -g WIFI-PROPERTIES.AP device show "$iface")" = yes
state=$(nmcli -g GENERAL.STATE device show "$iface")
if [[ $state != 30* ]]; then
    printf 'USB Wi-Fi must be disconnected and managed by NetworkManager (current: %s).\n' "$state" >&2
    exit 1
fi
if ip -4 route show match "$address/32" | grep -qv '^default '; then
    printf 'The requested AP address overlaps an existing route.\n' >&2
    exit 1
fi

read -r -p 'AP Wi-Fi name (SSID): ' ssid
read -r -s -p 'AP Wi-Fi passphrase (8–63 printable ASCII characters): ' wifi_key
printf '\n'
if [[ -z $ssid || ${#ssid} -gt 32 || ${#wifi_key} -lt 8 || ${#wifi_key} -gt 63 ||
      $wifi_key =~ [^[:print:]] ]]; then
    printf 'Invalid SSID or passphrase.\n' >&2
    exit 2
fi

install -d -m 0700 "$config"
tar -C /etc/NetworkManager -czf "$config/networkmanager-before-install.tgz" system-connections
install -d -m 0755 "$install_dir" "$install_dir/ui"
install -m 0755 "$stage/openfpv-groundstation" "$install_dir/"
install -m 0644 "$stage/deploy/record.py" "$install_dir/"
cp -R "$stage/ui/." "$install_dir/ui/"
chmod -R a+rX "$install_dir/ui"
install -m 0644 "$stage/deploy/"*.service /etc/systemd/system/

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc -sha256 \
    -days 3650 -subj '/CN=OpenFPV Ground Station CA' \
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign' -keyout "$config/ca.key" -out "$config/ca.crt"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -noenc \
    -subj '/CN=OpenFPV Ground Station' -keyout "$config/server.key" -out "$config/server.csr"
cat > "$config/server.ext" <<EXT
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=IP:$address
EXT
openssl x509 -req -in "$config/server.csr" -CA "$config/ca.crt" -CAkey "$config/ca.key" \
    -CAcreateserial -days 365 -sha256 -extfile "$config/server.ext" -out "$config/server.crt"
openssl rand -hex 24 > "$config/operator-passphrase"
install -m 0644 "$config/ca.crt" "$install_dir/openfpv-ca.crt"

cat > "$config/station.env" <<ENV
OPENFPV_LISTEN=$address:8443
OPENFPV_ROVER_IP=
OPENFPV_MAX_PWM=35
ENV
printf 'OPENFPV_AP_INTERFACE=%s\n' "$iface" > "$config/ap.env"
cat > "$config/ap.nft" <<RULES
add table inet openfpv_groundstation
flush table inet openfpv_groundstation
table inet openfpv_groundstation {
    chain forward {
        type filter hook forward priority -10; policy accept;
        iifname "$iface" drop
        oifname "$iface" drop
    }
    chain input {
        type filter hook input priority -10; policy accept;
        ip daddr $address tcp dport 8443 iifname != { "$iface", "lo" } drop
        iifname "$iface" tcp dport 22 drop
    }
}
RULES
nft -c -f "$config/ap.nft"
nmcli connection add type wifi ifname "$iface" con-name "$profile" ssid "$ssid" \
    connection.autoconnect no 802-11-wireless.mode ap 802-11-wireless.band bg 802-11-wireless.channel 1 \
    wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$wifi_key" \
    ipv4.method shared ipv4.addresses "$address/24" ipv4.never-default yes ipv6.method disabled
unset wifi_key
systemctl daemon-reload
systemctl start openfpv-groundstation.service
for attempt in {1..20}; do
    if python3 - "$address" "$install_dir/openfpv-ca.crt" <<'PY_HTTPS'
import http.client
import ssl
import sys

try:
    context = ssl.create_default_context(cafile=sys.argv[2])
    connection = http.client.HTTPSConnection(sys.argv[1], 8443, context=context, timeout=1)
    connection.request("GET", "/api/v1/status")
    sys.exit(connection.getresponse().status != 200)
except (OSError, http.client.HTTPException):
    sys.exit(1)
PY_HTTPS
    then
        systemctl enable openfpv-groundstation.service
        printf 'Ground station ready at https://%s:8443\n' "$address"
        exit 0
    fi
    sleep 1
done
systemctl stop openfpv-groundstation.service openfpv-groundstation-ap.service
printf 'HTTPS startup check failed; inspect journalctl -u openfpv-groundstation -u openfpv-groundstation-ap.\n' >&2
exit 1
