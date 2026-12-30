"""Unprivileged kiosk supervisor. Read local status only; never access control."""

import ipaddress
import json
import os
import signal
import ssl
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

STATE = Path("/run/openfpv-recovery/state.json")
PROFILE = str(Path.home() / "snap/firefox/common/openfpv-field")
CA = "/opt/openfpv-groundstation/openfpv-ca.crt"
LAUNCH = "/usr/local/bin/openfpv-field"
LABEL = {
    "missing": "登録USB子機を待っています",
    "multiple": "使用する子機を1本だけ挿してください",
    "pending": "USB子機の準備中",
    "unsupported": "AP非対応",
    "busy": "別の接続が使用中",
    "manual": "APが管理対象外で起動中",
    "config": "AP設定を確認してください",
    "starting": "基地局を起動中",
    "switch": "子機を切替中",
    "reconnect": "APに再接続中",
    "start": "基地局の起動待ち",
    "ok": "基地局稼働中",
    "unknown": "復旧サービスを確認してください",
}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def station():
    data = json.loads(STATE.read_text())
    if time.time() - data["time"] > 45:
        data["state"] = "unknown"
    if data["state"] != "ok":
        return data, {}
    address = str(
        ipaddress.IPv4Address(
            Path("/usr/local/lib/openfpv-recovery/address").read_text().strip()
        )
    )
    if not subprocess.check_output(["ip", "route", "get", address]).startswith(
        b"local "
    ):
        return data, {}
    ctx = ssl.create_default_context(cafile=CA)
    op = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        NoRedirect(),
        urllib.request.HTTPSHandler(context=ctx),
    )
    with op.open(f"https://{address}:8443/api/v1/status", timeout=2) as res:
        return data, json.load(res)


def firefox():
    result = subprocess.run(
        ["pgrep", "-u", str(os.getuid()), "-x", "firefox"],
        check=False,
        capture_output=True,
        text=True,
    )
    if result.returncode not in (0, 1):
        raise RuntimeError("Cannot check kiosk")
    return [int(i) for i in result.stdout.split()]


def close_kiosk(pid):
    proc = Path("/proc") / str(pid)
    fd = os.pidfd_open(pid)
    try:
        argv = (proc / "cmdline").read_bytes().split(b"\0")
        if (
            proc.stat().st_uid != os.getuid()
            or b"--kiosk" not in argv
            or PROFILE.encode() not in argv
        ):
            return False
        signal.pidfd_send_signal(fd, signal.SIGTERM)
        return True
    finally:
        os.close(fd)


def message(data, status):
    text = LABEL[data["state"]] + "   " + (data.get("adapter") or "")
    text += f"\nAP切断の観測 {data['drops']} 回    再試行 {data['attempts']} 回"
    if status:
        text += "\n" + ("車体接続中" if status["connected"] else "車体の接続待ち")
        text += "    " + status["control"]
        if status.get("rssi_age_ms") is not None and status["rssi_age_ms"] < 3000:
            text += f"    {status['rssi_dbm']} dBm"
        age = status.get("frame_age_ms")
        text += "\n" + ("映像待ち" if age is None else f"最新映像の受信から {age} ms")
    elif data["state"] == "ok":
        text += "\nHTTPS応答待ち"
    return text


def supervise():
    generation = None
    last = None
    retry = 0
    while True:
        try:
            data, status = station()
            state = data["state"]
            if state != last:
                last = state
                subprocess.run(["notify-send", "OpenFPV", LABEL[state]], check=False)
            if status and data["generation"] and time.monotonic() > retry:
                current = data["generation"]
                pids = firefox()
                if status.get("control") == "idle" and not (
                    status.get("archive") or {}
                ).get("name"):
                    if not pids:
                        subprocess.run(
                            ["systemd-run", "--user", "--collect", LAUNCH], check=True
                        )
                        generation = current
                        retry = time.monotonic() + 20
                    elif generation is None:
                        generation = current
                    elif (
                        generation != current
                        and len(pids) == 1
                        and close_kiosk(pids[0])
                    ):
                        generation = current
                        retry = time.monotonic() + 3
        except (
            OSError,
            ValueError,
            RuntimeError,
            KeyError,
            subprocess.SubprocessError,
        ) as error:
            if type(error) != last:
                print(type(error).__name__, flush=True)
                last = type(error)
        time.sleep(3)


def panel():
    import gi

    gi.require_version("Gtk", "3.0")
    from gi.repository import GLib, Gtk

    w = Gtk.Window(title="OpenFPV  |  基地局診断")
    w.set_border_width(24)
    w.set_default_size(410, 210)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=16)
    w.add(box)
    label = Gtk.Label(label="状態を確認中…", xalign=0)
    box.pack_start(label, True, True, 0)
    button = Gtk.Button(label="専用ブラウザを開く")
    box.add(button)
    button.connect(
        "clicked",
        lambda *_: subprocess.Popen(["systemd-run", "--user", "--collect", LAUNCH]),
    )
    w.connect("destroy", Gtk.main_quit)

    def refresh():
        try:
            data, status = station()
            label.set_text(message(data, status))
            button.set_sensitive(status.get("control") == "idle" and not firefox())
        except (
            ValueError,
            OSError,
            RuntimeError,
            KeyError,
            subprocess.SubprocessError,
        ):
            label.set_text("基地局の応答待ち")
            button.set_sensitive(False)
        return True

    w.show_all()
    GLib.timeout_add_seconds(2, refresh)
    refresh()
    Gtk.main()


if __name__ == "__main__":
    if sys.argv[1:] == ["--status"]:
        print(message(*station()))
    elif sys.argv[1:] == ["--panel"]:
        panel()
    else:
        supervise()
