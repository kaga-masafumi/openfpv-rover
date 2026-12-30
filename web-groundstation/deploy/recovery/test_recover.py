import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import call, patch

import recover as r
import screen

rt, tp = "usbA", "usbB"


class Recovery(unittest.TestCase):
    def setUp(self):
        patcher = patch.dict(r.NICS, r.adapters([rt, tp]))
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_validation(self):
        for bad in ([], [rt, rt], ["../x"], ["-v"], ['usb"'], ["x" * 16]):
            with self.assertRaises(ValueError):
                r.adapters(bad)

    def test_decisions(self):
        cases = [
            ({}, "active", "active", "missing"),
            ({rt: "ready"}, "active", "active", "reconnect"),
            ({rt: "ap"}, "active", "active", "ok"),
            ({rt: "ap"}, "active", "failed", "start"),
            ({rt: "ready"}, "failed", "inactive", "start"),
            ({tp: "ready"}, "failed", "inactive", "switch"),
            ({tp: "ready"}, "active", "active", "switch"),
            ({tp: "busy"}, "failed", "inactive", "busy"),
            ({tp: "unsupported"}, "inactive", "inactive", "unsupported"),
            ({rt: "ready", tp: "ready"}, "inactive", "inactive", "multiple"),
            ({rt: "ap", tp: "ready"}, "active", "active", "ok"),
            ({rt: "ready"}, "activating", "inactive", "starting"),
            ({rt: "ap"}, "inactive", "inactive", "manual"),
        ]
        for devices, ap, server, expected in cases:
            with self.subTest(devices=devices, expected=expected):
                self.assertEqual(r.decide(devices, rt, ap, server)[0], expected)
        self.assertEqual(
            r.decide({rt: "ready"}, "other", "active", "active")[0], "config"
        )

    @patch("recover.run")
    @patch("recover.devices", return_value={rt: "ready"})
    @patch("recover.profile", return_value=rt)
    def test_replug_keeps_session(self, profile, devices, run):
        r.recover("reconnect", rt, rt)
        self.assertEqual(
            run.call_args_list,
            [
                call("nft", "list", "table", "inet", "openfpv_groundstation"),
                call(
                    "nmcli", "--wait", "30", "con", "up", r.P, "ifname", rt, timeout=36
                ),
            ],
        )

    @patch("recover.run")
    @patch("recover.devices", return_value={})
    def test_disappeared(self, devices, run):
        r.recover("switch", tp, rt)
        run.assert_not_called()

    def test_switch(self):
        with (
            TemporaryDirectory() as d,
            patch.object(r, "CFG", Path(d)),
            patch.object(r, "RUNTIME", Path(d)),
            patch.object(r, "BASE", Path(d) / "base"),
            patch("recover.run") as run,
        ):
            r.BASE.mkdir()
            (r.BASE / "interface").write_text(rt)
            (r.BASE / "ap.env").write_text(f"OPENFPV_AP_INTERFACE={rt}\n")
            (r.BASE / "ap.nft").write_text(f'iifname "{rt}" drop')
            r.switch(rt, tp)
            self.assertEqual((r.CFG / "ap.nft").read_text(), f'iifname "{tp}" drop')
            run.side_effect = [None, ValueError("failed NM"), None, None]
            with self.assertRaises(ValueError):
                r.switch(tp, rt)
            self.assertEqual(
                (r.CFG / "ap.env").read_text(), f"OPENFPV_AP_INTERFACE={tp}\n"
            )
            self.assertFalse((r.CFG / "recovery-pending").exists())

    @patch("recover.switch")
    @patch("recover.run")
    @patch("recover.devices", side_effect=[{tp: "ready"}, {tp: "ready"}, {}])
    @patch("recover.profile", return_value=rt)
    def test_disconnect_during_switch(self, profile, devices, run, switch):
        r.recover("switch", tp, rt)
        switch.assert_not_called()
        run.assert_called_once_with("systemctl", "stop", r.P, r.AP, timeout=130)

    @patch("recover.run")
    @patch("recover.devices", return_value={rt: "busy"})
    def test_never_take_over_busy_device(self, devices, run):
        r.recover("reconnect", rt, rt)
        r.recover("switch", "other", rt)
        run.assert_not_called()

    @patch("screen.signal.pidfd_send_signal")
    @patch("screen.os.pidfd_open")
    def test_preserve_other_browsers(self, pidfd, send):
        import os

        pidfd.return_value = os.open(os.devnull, os.O_RDONLY)
        self.assertFalse(screen.close_kiosk(os.getpid()))
        send.assert_not_called()

    def test_no_stale_signal(self):
        text = screen.message(
            {"state": "ok", "drops": 0, "attempts": 0},
            {
                "connected": False,
                "control": "idle",
                "rssi_age_ms": 9999,
                "rssi_dbm": -30,
                "frame_age_ms": None,
            },
        )
        self.assertNotIn("dBm", text)
        self.assertIn("映像待ち", text)


if __name__ == "__main__":
    unittest.main()
