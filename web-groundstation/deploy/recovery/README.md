# USB access point recovery

This optional add-on runs on a dedicated Linux ground station installed with
[the station installer](../../README.md#install-on-a-dedicated-linux-ground-station).
It watches an explicit list of USB Wi-Fi interfaces. Returning the same adapter
can restore the AP without restarting the Web service. Changing adapters stops
the station and the AP, updates the interface in the firewall, service environment
and NetworkManager profile, then starts the station with its AP dependency.

## Setup

Use a separate management connection. Disconnect motor power, stop recordings
and keep the vehicle disarmed throughout setup and USB tests. Check that the
existing station and its AP are running and that the station is enabled at boot.
Use stable, distinct names for dedicated AP adapters only. Never list the
management interface. Use the shell variables below for your local interface
names. The first entry must be the active AP. Omit the second for a single adapter.

Run these commands from this directory on the station. The check is read-only.

```bash
python3 -I recover.py --check "$AP_INTERFACE" "$SPARE_INTERFACE"
sudo ./install.sh "$AP_INTERFACE" "$SPARE_INTERFACE"
```

The check should print `ok USB 1 active active`. The installer requires Python 3.10+
and the existing NetworkManager, nftables and systemd installation. It stores
the adapter list and original AP templates under
`/etc/openfpv-groundstation/recovery-original`. Switching derives the new
configuration from these templates. Remove recovery before editing the AP
configuration. Installation retains the live station and transfers boot startup
to `openfpv-recovery.service`. No sudoers entries are required.

### Optional Firefox kiosk

For an existing [field session](../../README.md#optional-dedicated-field-pc),
add `--kiosk` before the first interface argument at installation. This requires
an active graphical login as `openfpv-field`, a working single-instance
`/usr/local/bin/openfpv-field` ticket launcher, Firefox, procps, notify-send,
PyGObject and GTK 3. The account's dedicated Firefox profile must be
`~/snap/firefox/common/openfpv-field`. The launcher and account are site-provided.
The user service waits for local HTTPS with CA verification. It restarts a closed
kiosk on an idle station. After a station restart it can close a single matching
kiosk to obtain a new ticket when idle and no station recording is reported.
Save browser-local recordings first. The service cannot detect unsaved browser clips.
Open **OpenFPV 基地局診断** in the desktop application menu for status.

## Verification and maintenance

1. With motor power off, unplug the AP adapter. Check for `missing`, then reconnect
   it. Look for `reconnect` followed by `ok`. Verify fresh frames separately.
2. Plug in only the registered spare. Check the AP and station after `switch`.
   Multiple candidates, occupied interfaces and unregistered names block switching.
3. Check boot with the adapter absent, then connect it after login. Verify the
   management route, operator login, video and recording playback.

```bash
python3 -I /usr/local/lib/openfpv-recovery/screen.py --status
journalctl -b -u openfpv-recovery
systemctl is-active openfpv-recovery openfpv-groundstation-ap openfpv-groundstation
```

The AP drop count tracks observed transitions since the recovery service started.
The frame age is elapsed time since the station received the frame. Neither
metric measures packet loss. An active AP does not establish a vehicle connection.

Recovery leaves the existing automatic re-ARM preference unchanged. A surviving
operator session can retry ARM under the station's existing link-loss rules.
The recovery service never sends drive or ARM commands. Explicit STOP and
session loss still cancel the previous drive intent.

To pause recovery for maintenance, stop `openfpv-recovery.service` first.
For a kiosk, also stop `openfpv-screen.service` with `systemctl --user` in the
field session. Restart them after maintenance. To restore the previous boot
policy and keep the currently selected adapter, run the following while idle
and outside a switch.

```bash
sudo /usr/local/lib/openfpv-recovery/install.sh --remove
```

The backup stays under `/etc/openfpv-groundstation`. Keep it private. If interrupted
during a switch, allow recovery to finish restoring the previous profile before
removing the service. A failed AP activation after a completed switch is retried
with the selected adapter. Use `python3 -m unittest -v` here for simulated tests.
