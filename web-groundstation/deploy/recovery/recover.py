"""Recover a dedicated NetworkManager AP, never send rover commands."""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

P = "openfpv-groundstation"
AP = P + "-ap"
CFG = Path("/etc") / P
BASE = CFG / "recovery-original"
RUNTIME = Path("/run/openfpv-recovery")
NICS = {}
os.environ.update(LC_ALL="C", PATH="/usr/sbin:/usr/bin:/sbin:/bin")


def adapters(names):
    if not names or any(
        not re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]{0,14}", n) for n in names
    ):
        raise ValueError("Expected one or more dedicated USB Wi-Fi interface names")
    if len(set(names)) != len(names):
        raise ValueError("Duplicate adapter")
    return {n: f"USB {i}" for i, n in enumerate(names, 1)}


def run(*args, timeout=12):
    return subprocess.run(
        args, check=True, timeout=timeout, text=True, stdout=subprocess.PIPE
    ).stdout.strip()


def service(unit):
    return run("systemctl", "show", "-p", "ActiveState", "--value", unit)


def devices():
    found = {}
    for nic in NICS:
        path = Path("/sys/class/net") / nic
        if not (path / "device/../idVendor").is_file():
            continue
        # Ignore non-USB and non-Wi-Fi interfaces even when explicitly listed.
        if not (path / "phy80211").exists():
            continue
        state = run("nmcli", "-g", "GENERAL.STATE", "dev", "show", nic).partition(" ")[
            0
        ]
        if state == "100":
            name = run("nmcli", "-g", "GENERAL.CONNECTION", "dev", "show", nic)
            found[nic] = "ap" if name == P else "busy"
        elif state == "30":
            found[nic] = (
                "ready"
                if run("nmcli", "-g", "WIFI-PROPERTIES.AP", "dev", "show", nic) == "yes"
                else "unsupported"
            )
        else:
            found[nic] = "pending"
    return found


def decide(nics, old, ap, station):
    if old not in NICS:
        return "config", None
    if ap in ("activating", "deactivating") or station in (
        "activating",
        "deactivating",
    ):
        return "starting", old
    if nics.get(old) == "ap":
        if ap != "active":
            return "manual", old
        return ("ok" if station == "active" else "start"), old
    if not nics:
        return "missing", None
    if len(nics) != 1:
        return "multiple", None
    nic, state = next(iter(nics.items()))
    if state != "ready":
        return ("busy" if state == "ap" else state), nic
    if old != nic:
        return "switch", nic
    return ("reconnect" if ap == "active" else "start"), nic


def profile():
    return run("nmcli", "-g", "connection.interface-name", "con", "show", P)


def atomic(path, data, mode=0o600):
    tmp = path.with_suffix(path.suffix + ".recovery-tmp")
    tmp.write_bytes(data)
    tmp.chmod(mode)
    tmp.replace(path)


def apply_profile(nic):
    original = (BASE / "interface").read_text().strip()
    if original not in NICS or nic not in NICS:
        raise ValueError("Unregistered adapter")
    files = {}
    for f in ("ap.env", "ap.nft"):
        text = (BASE / f).read_bytes()
        if f == "ap.env":
            token = f"OPENFPV_AP_INTERFACE={original}".encode()
            replacement = f"OPENFPV_AP_INTERFACE={nic}".encode()
            if text.strip() != token:
                raise ValueError("Unexpected AP environment")
        else:
            token = f'"{original}"'.encode()
            replacement = f'"{nic}"'.encode()
        if token not in text:
            raise ValueError("Unexpected AP template")
        files[f] = text.replace(token, replacement)
    atomic(RUNTIME / "candidate", files["ap.nft"])
    run("nft", "-c", "-f", str(RUNTIME / "candidate"))
    for f, data in files.items():
        atomic(CFG / f, data)
    run("nmcli", "con", "modify", P, "connection.interface-name", nic)


def switch(old, nic):
    # Persist intent so a power loss between the three writes is recoverable.
    marker = CFG / "recovery-pending"
    atomic(marker, old.encode())
    try:
        apply_profile(nic)
    except Exception:
        apply_profile(old)
        marker.unlink()
        raise
    marker.unlink()


def recover(action, nic, old):
    if (
        action not in ("start", "reconnect", "switch")
        or nic not in NICS
        or old not in NICS
    ):
        return
    if (action == "switch") != (nic != old):
        return
    allowed = ("ready", "ap") if action == "start" else ("ready",)
    if devices().get(nic) not in allowed or profile() != old:
        return
    if action == "switch":
        if devices() != {nic: "ready"} or (Path("/sys/class/net") / old).exists():
            return
        # Change the firewall only while the AP and station are stopped.
        run("systemctl", "stop", P, AP, timeout=130)
        if devices() != {nic: "ready"} or profile() != old:
            return
        switch(old, nic)
    if action == "reconnect":
        # The oneshot unit and its firewall survive hot unplug. Keep the
        # running server and its original control and failsafe policy intact.
        run("nft", "list", "table", "inet", "openfpv_groundstation")
        run("nmcli", "--wait", "30", "con", "up", P, "ifname", nic, timeout=36)
    else:
        run("systemctl", "start", P, timeout=130)


def main():
    once = sys.argv[1:2] == ["--check"]
    if not once and (os.geteuid() or sys.argv[1:]):
        raise SystemExit("Use --check for a read-only probe")
    names = sys.argv[2:] if once else (BASE / "adapters").read_text().splitlines()
    NICS.update(adapters(names))
    pending = CFG / "recovery-pending"
    last = None
    retries = drops = 0
    seen = False
    next_try = 0
    while True:
        try:
            if not once and pending.exists():
                run("systemctl", "stop", P, AP, timeout=130)
                apply_profile(pending.read_text().strip())
                pending.unlink()
            old = profile()
            if run("nmcli", "-g", "802-11-wireless.mode", "con", "show", P) != "ap":
                raise ValueError("Unexpected NetworkManager profile")
            ap, station = service(AP), service(P)
            nics = devices()
            action, nic = decide(nics, old, ap, station)
            generation = run("systemctl", "show", "-p", "InvocationID", "--value", P)
            if once:
                print(action, NICS.get(nic), ap, station)
                return
            now = time.monotonic()
            if last != (action, nic):
                print(action, NICS.get(nic), flush=True)
                last = action, nic
                next_try = now + 2
                retries = 0
            if seen and "ap" not in nics.values():
                drops += 1
            seen = "ap" in nics.values()
            data = {
                "state": action,
                "adapter": NICS.get(nic),
                "generation": generation,
                "drops": drops,
                "attempts": retries,
                "time": time.time(),
            }
            atomic(RUNTIME / "state.json", json.dumps(data).encode(), 0o644)
            if action in ("start", "reconnect", "switch") and now >= next_try:
                retries += 1
                next_try = now + min(60, 4 * 2 ** min(retries, 4))
                recover(action, nic, old)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            if once:
                raise
            print("Recovery error:", error, flush=True)
            time.sleep(4)
        time.sleep(2)


if __name__ == "__main__":
    main()
