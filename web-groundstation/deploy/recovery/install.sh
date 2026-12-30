#!/bin/bash
# Install only on a working dedicated station. Run with the AP already active.
set -euo pipefail
umask 077
export SYSTEMD_PAGER=cat PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
cd "$(dirname "$0")"
p=openfpv-groundstation
cfg=/etc/$p
backup=$cfg/recovery-original
lib=/usr/local/lib/openfpv-recovery
daemon=/etc/systemd/system/openfpv-recovery.service
userunit=/etc/systemd/user/openfpv-screen.service
wants=/etc/systemd/user/graphical-session.target.wants
desktop=/usr/local/share/applications/openfpv-diagnostics.desktop
kiosk=no

fail() { echo "$*" >&2; exit 1; }

userctl() {
    local uid
    uid=$(id -u openfpv-field) || return 1
    runuser -u openfpv-field -- env XDG_RUNTIME_DIR="/run/user/$uid" \
        DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" systemctl --user "$@"
}

restore() {
    # Keep the currently selected adapter and restore the original boot policy.
    systemctl enable "$p"
    systemctl disable --now openfpv-recovery.service
    if [[ $kiosk == yes ]]; then
        userctl stop openfpv-screen.service || true
        rm -f "$wants/openfpv-screen.service" "$userunit" "$desktop"
        userctl daemon-reload || true
    fi
    rm -f "$daemon"
    systemctl daemon-reload
    mv "$backup" "$cfg/recovery-backup-$(date +%s)-$$"
    echo "Recovery disabled. Previous settings retained under $cfg."
}

[[ $EUID == 0 ]] || fail "Run as root"
if [[ ${1:-} == --remove ]]; then
    [[ -f $backup/interface && -f $daemon ]] || fail "No installation found"
    [[ ! -e $cfg/recovery-pending ]] || fail "Wait for adapter switch to finish"
    kiosk=$(cat "$backup/kiosk")
    restore
    exit 0
fi
if [[ ${1:-} == --kiosk ]]; then
    kiosk=yes
    shift
    userctl is-active --quiet graphical-session.target || fail "Log in as openfpv-field first"
    [[ -x /usr/local/bin/openfpv-field ]] || fail "Install the field launcher first"
    [[ ! -e $userunit && ! -e $desktop && ! -e $wants/openfpv-screen.service ]] ||
        fail "Kiosk files already present"
    command -v notify-send >/dev/null
    python3 -I -c 'import gi; gi.require_version("Gtk", "3.0"); from gi.repository import Gtk'
fi
(( $# )) || fail "Usage: sudo ./install.sh [--kiosk] AP_INTERFACE [OTHER_USB_INTERFACE ...]"
[[ ! -e $backup && ! -e $daemon && ! -e $cfg/recovery-pending ]] || fail "Existing recovery configuration"
systemctl is-active --quiet "$p" || fail "Start the station first"
systemctl is-active --quiet "$p-ap" || fail "Start the AP service first"
[[ $(systemctl is-enabled "$p") == enabled ]] || fail "Expected station enabled at boot"
[[ $(nmcli -g connection.autoconnect con show "$p") == no ]] || fail "Unexpected autoconnect"
nic=$(nmcli -g connection.interface-name con show "$p")
[[ $nic == "$1" ]] || fail "First interface must be the current AP"
[[ $(python3 -I recover.py --check "$@") == "ok "* ]] || fail "AP preflight failed"
address=$(nmcli -g ipv4.addresses con show "$p")
address=${address%/*}
python3 -I -c 'import ipaddress,sys; ipaddress.IPv4Address(sys.argv[1])' "$address"
grep -Fxq "OPENFPV_AP_INTERFACE=$nic" "$cfg/ap.env"
grep -Fq "\"$nic\"" "$cfg/ap.nft"
nft -c -f "$cfg/ap.nft"

install -d -m755 "$lib"
install -m644 recover.py screen.py "$lib/"
install -m755 install.sh "$lib/install.sh"
printf '%s\n' "$address" >"$lib/address"
chmod 644 "$lib/address"
mkdir -m700 "$backup"
cp -p "$cfg"/ap.{env,nft} "$backup/"
printf '%s\n' "$nic" >"$backup/interface"
printf '%s\n' "$@" >"$backup/adapters"
printf '%s\n' "$kiosk" >"$backup/kiosk"
install -m644 openfpv-recovery.service "$daemon"
trap 'echo "Install failed, reverting units" >&2; restore' ERR
systemctl daemon-reload
systemctl enable --now openfpv-recovery.service
for i in {1..12}; do
    if [[ -s /run/openfpv-recovery/state.json ]]; then break; fi
    sleep 1
done
test -s /run/openfpv-recovery/state.json
python3 -I "$lib/screen.py" --status
if [[ $kiosk == yes ]]; then
    install -d -m755 "$wants" /usr/local/share/applications
    install -m644 openfpv-screen.service "$userunit"
    install -m644 openfpv-diagnostics.desktop "$desktop"
    ln -s ../openfpv-screen.service "$wants/openfpv-screen.service"
    userctl daemon-reload
    userctl start openfpv-screen.service
    userctl is-active openfpv-screen.service
fi
systemctl is-active openfpv-recovery.service
# Recovery owns boot sequencing. Keep the current station session running.
systemctl disable "$p"
trap - ERR
echo "Recovery enabled. No sudoers changes."
