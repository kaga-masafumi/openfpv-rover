#!/usr/bin/env bash
# Install a previously built candidate on a Linux ground station.
set -euo pipefail
cd -- "$(dirname -- "$0")"
[[ $EUID == 0 ]]
sha256sum -c SHA256SUMS
root=/opt/openfpv-groundstation
station=openfpv-groundstation.service
web_socket=openfpv-rover-web.socket
web_service=openfpv-rover-web.service
units=/etc/systemd/system
dropin=$units/$station.d/70-rover-api.conf
operator_user=${OPENFPV_OPERATOR_USER:-${SUDO_USER:-}}
if [[ -z "$operator_user" || $(id -u -- "$operator_user") == 0 ]]; then
  echo 'Run through sudo from the operator account, or set OPENFPV_OPERATOR_USER.' >&2
  exit 1
fi
group=$(id -gn "$operator_user")
gid=$(id -g "$operator_user")
socket=/run/openfpv-rover/control.sock
test -x /usr/lib/systemd/systemd-socket-proxyd
test -f "$root/openfpv-ca.crt"

check_https() {
  local attempts=$1
  python3 - "$root/openfpv-ca.crt" "$attempts" <<'PY'
import json, ssl, sys, time, urllib.request
ctx = ssl.create_default_context(cafile=sys.argv[1])
for _ in range(int(sys.argv[2])):
    try:
        with urllib.request.urlopen("https://10.42.0.1:8443/api/v1/status", context=ctx, timeout=1) as response:
            status = json.load(response)
        if status.get("control") == "idle":
            print("HTTPS ready and idle. Vehicle connected =", status.get("connected"))
            break
    except (OSError, ValueError):
        pass
    time.sleep(0.3)
else:
    sys.exit("The station must report idle over HTTPS.")
PY
}
check_https 8
backup=$(mktemp -d "$root/.before-rover-api.XXXXXXXX")
cp -a "$root/openfpv-groundstation" "$root/ui" "$backup/"
if [[ -f "$root/roverctl.py" ]]; then cp -a "$root/roverctl.py" "$backup/"; fi
if [[ -d "$root/skills" ]]; then cp -a "$root/skills" "$backup/"; fi
for file in "$dropin" "$units/$web_socket" "$units/$web_service"; do
  if [[ -f "$file" ]]; then cp -a "$file" "$backup/"; fi
done
if systemctl is-enabled --quiet "$web_socket" 2>/dev/null; then touch "$backup/web-enabled"; fi

rollback() {
  trap - ERR
  systemctl stop "$web_socket" "$web_service" 2>/dev/null || true
  systemctl stop "$station" || true
  systemctl disable "$web_socket" 2>/dev/null || true
  install -m 0755 "$backup/openfpv-groundstation" "$root/openfpv-groundstation"
  cp -a "$backup/ui/." "$root/ui/"
  if [[ -f "$backup/roverctl.py" ]]; then cp -a "$backup/roverctl.py" "$root/"; else rm -f "$root/roverctl.py"; fi
  if [[ -d "$backup/skills" ]]; then cp -a "$backup/skills/." "$root/skills/"; else rm -f "$root/skills/openfpv-rover-control/SKILL.md"; fi
  local file
  for file in "$dropin" "$units/$web_socket" "$units/$web_service"; do
    if [[ -f "$backup/${file##*/}" ]]; then cp -a "$backup/${file##*/}" "$file"; else rm -f "$file"; fi
  done
  systemctl daemon-reload
  systemctl start "$station"
  if [[ -f "$backup/web-enabled" ]]; then systemctl enable --now "$web_socket"; fi
  printf 'Restored previous station from %s\n' "$backup" >&2
}
{
  printf '#!/usr/bin/env bash\nset -euo pipefail\n[[ $EUID == 0 ]]\n'
  for var in root station web_socket web_service units dropin backup; do
    printf '%s=%q\n' "$var" "${!var}"
  done
  declare -f check_https rollback
  printf 'check_https 8\nrollback\n'
} > "$backup/restore.sh"
chmod 0700 "$backup/restore.sh"
trap rollback ERR
systemctl stop "$web_socket" "$web_service" 2>/dev/null || true
systemctl stop "$station"
install -D -m 0755 openfpv-groundstation "$root/openfpv-groundstation"
install -D -m 0755 roverctl.py "$root/roverctl.py"
install -D -m 0644 skills/openfpv-rover-control/SKILL.md "$root/skills/openfpv-rover-control/SKILL.md"
install -d -m 0755 "$root/ui/assets" "$(dirname "$dropin")"
install -m 0644 ui/assets/* "$root/ui/assets/"
install -m 0644 ui/index.html "$root/ui/index.html"
cat > "$dropin" <<CONF
[Service]
RuntimeDirectory=openfpv-rover
RuntimeDirectoryMode=0755
SupplementaryGroups=$group
Environment=OPENFPV_CONTROL_SOCKET=$socket OPENFPV_CONTROL_GID=$gid OPENFPV_WEB_BIND=127.0.0.1:18443
CONF
install -m 0644 "$web_socket" "$web_service" "$units/"
systemctl daemon-reload
systemctl start "$station"
systemctl enable --now "$web_socket"
check_https 24
printf '{"method":"status"}\n' | runuser -u "$operator_user" -- "$root/roverctl.py" bridge | python3 -c '
import json, sys
reply = json.load(sys.stdin)
assert reply["ok"] and reply["result"]["vehicle"] == "idle", reply
print("Unix control API ready. Vehicle =", reply["result"]["vehicle"])
'
trap - ERR

# Existing kiosk tabs from builds with memory-only keys need one fresh ticket.
# The supervisor restarts only the dedicated browser.
if id openfpv-field >/dev/null 2>&1; then
  field_uid=$(id -u openfpv-field)
  if [[ ! -f "/var/lib/openfpv-groundstation/field-browser-$field_uid" && -S "/run/user/$field_uid/bus" ]] &&
    runuser -u openfpv-field -- env XDG_RUNTIME_DIR="/run/user/$field_uid" \
      DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$field_uid/bus" \
      systemctl --user is-active --quiet openfpv-screen.service; then
    runuser -u openfpv-field -- /usr/bin/python3 -I - <<'PY_KIOSK' || true
from pathlib import Path
import os
import signal

profile = str(Path.home() / "snap/firefox/common/openfpv-field").encode()
for process in Path("/proc").iterdir():
    if not process.name.isdecimal():
        continue
    try:
        fd = os.pidfd_open(int(process.name))
        try:
            argv = (process / "cmdline").read_bytes().split(b"\0")
            if process.stat().st_uid == os.getuid() and b"--kiosk" in argv and profile in argv:
                signal.pidfd_send_signal(fd, signal.SIGTERM)
                print("Refreshing the dedicated Firefox to obtain a new operator session.")
                break
        finally:
            os.close(fd)
    except OSError:
        continue
PY_KIOSK
  fi
fi
printf 'Installed control API. Restore with sudo bash %q\n' "$backup/restore.sh"
