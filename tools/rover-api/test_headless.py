#!/usr/bin/env python3
"""End-to-end station API against a simulated UDP rover. No hardware is used."""

import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import tempfile
import threading
import time
import unittest

STATION = "127.0.0.21"
ROVER = "127.0.0.22"
TOKEN = "A" * 32
ROOT = Path(__file__).resolve().parents[2]


class Vehicle:
    def __init__(self):
        self.radio = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.radio.bind((ROVER, 8888))
        self.radio.settimeout(.01)
        self.messages = []
        self.online = True
        self.video_online = True
        self.ack_drive = True
        self.nav = None
        self.jpeg = b"\xff\xd8\xff\xd9"
        self.done = threading.Event()
        self.worker = threading.Thread(target=self.serve, daemon=True)
        self.worker.start()

    def serve(self):
        frame_id = 0
        next_frame = 0
        next_nav = 0
        epoch = 0
        while not self.done.is_set():
            if self.online and self.video_online and time.monotonic() >= next_frame:
                frame_id = (frame_id + 1) % 65536
                jpeg = self.jpeg
                count = (len(jpeg) + 1399) // 1400
                for index in range(count):
                    chunk = jpeg[index * 1400:(index + 1) * 1400]
                    packet = struct.pack("<HHHHQ", frame_id, index, count, len(chunk), 0) + chunk
                    self.radio.sendto(packet, (STATION, 5000))
                next_frame = time.monotonic() + .025
            nav = self.nav
            if self.online and nav is not None and time.monotonic() >= next_nav:
                lon, valid = nav
                epoch += 1
                ms = epoch * 50
                sample = {
                    "boot": 101, "seq": epoch, "ms": ms, "uart": True, "rx": ms, "bytes": ms,
                    "ubx": epoch, "bad": 0, "message": 263, "count": epoch,
                    "pvt": {"ms": ms, "tow": ms, "type": 3, "ok": valid, "sv": 12,
                            "lat": 0, "lon": lon, "msl": 0, "speed": 0, "course": 0,
                            "hacc": 500, "vacc": 1000, "utc": [2027, 1, 1, 0, 0, 0], "valid": 7},
                    "mag": "ok", "mag_ms": ms, "xyz": [0, 100, 0], "pwm": [0, 0],
                }
                self.radio.sendto(("NAV1 " + json.dumps(sample)).encode(), (STATION, 8890))
                next_nav = time.monotonic() + .05
            try:
                data, sender = self.radio.recvfrom(1024)
            except TimeoutError:
                continue
            command = data.decode().strip()
            self.messages.append((time.monotonic(), command))
            reply = None
            if command == "PING":
                reply = "PONG"
            elif command == "STOP":
                reply = "OK STOP"
            elif command.startswith("ARM? "):
                reply = f"CHALLENGE {command.split()[1]} {TOKEN}"
            elif command.startswith("ARM "):
                reply = "OK " + command
            elif command.startswith("DRIVE ") and self.ack_drive:
                reply = "OK " + " ".join(command.split()[:3])
            if reply and self.online:
                self.radio.sendto((reply + "\n").encode(), sender)

    def close(self):
        self.done.set()
        self.worker.join(timeout=1)
        self.radio.close()


class Client:
    def __init__(self, path):
        self.socket = socket.socket(socket.AF_UNIX)
        self.socket.settimeout(5)
        self.socket.connect(str(path))
        self.reader = self.socket.makefile("rb")

    def send(self, method, **args):
        self.socket.sendall(json.dumps({"method": method, **args}).encode() + b"\n")

    def read(self):
        return json.loads(self.reader.readline())

    def call(self, method, **args):
        self.send(method, **args)
        return self.read()

    def close(self):
        self.reader.close()
        self.socket.close()


def until(condition, seconds=4):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if result := condition():
            return result
        time.sleep(.01)
    raise AssertionError("condition did not become true")


class HeadlessTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "control.sock"
        self.vehicle = Vehicle()
        self.addCleanup(self.vehicle.close)
        binary = os.environ.get("ROVER_TEST_BIN", ROOT / "web-groundstation/target/debug/openfpv-groundstation")
        env = {**os.environ, "OPENFPV_HEADLESS": "1", "OPENFPV_LISTEN": STATION + ":18443",
               "OPENFPV_ROVER_IP": ROVER, "OPENFPV_CONTROL_SOCKET": str(self.path),
               "OPENFPV_STATE_DIR": self.temp.name}
        if self._testMethodName.startswith("test_gps"):
            env.update(OPENFPV_GPS_TURN_SIGN="normal", OPENFPV_GPS_FORWARD_MS="500")
            profile = {"active": {"compass": {"yaw_deg": 180, "invert_y": False, "calibration": [0, 0, 1, 1]},
                       "verified": True, "declination": 0, "quality": {"cv": .03, "grade": "Excellent",
                       "samples": 120, "timestamp_ms": 1}}, "previous": None}
            (self.path.parent / "compass.json").write_text(json.dumps(profile))
        self.process = subprocess.Popen([binary], env=env)
        self.addCleanup(self.stop_station)
        until(self.path.exists)
        self.client = Client(self.path)
        self.addCleanup(self.client.close)
        until(lambda: self.client.call("camera_snapshot").get("result", {}).get("live"))

    def stop_station(self):
        self.process.terminate()
        self.process.wait(timeout=5)

    def frame(self):
        return self.client.call("camera_snapshot")["result"]["frame_id"]

    def motions(self):
        return [(at, msg) for at, msg in self.vehicle.messages if msg.startswith("DRIVE ")]

    def test_camera_arm_one_motion_and_new_image(self):
        other = Client(self.path)
        self.addCleanup(other.close)
        frame = self.frame()
        self.assertFalse(self.client.call("move", direction="forward", duration_ms=80, frame_id=frame)["ok"])
        arm = self.client.call("arm")["result"]
        self.assertTrue(arm["authorized"])
        self.assertFalse(arm["vehicle_armed"])
        self.assertFalse(other.call("arm")["ok"])
        self.assertFalse(any(cmd.startswith("ARM?") for _, cmd in self.vehicle.messages))
        result = self.client.call("move", direction="left", duration_ms=80, frame_id=frame)["result"]
        self.assertTrue(result["stop_acknowledged"])
        self.assertFalse(result["vehicle_armed"])
        [(motion_at, cmd)] = self.motions()
        self.assertTrue(cmd.endswith(" -200 200"))
        stopped_at = next(at for at, msg in self.vehicle.messages if at >= motion_at and msg == "STOP")
        self.assertGreaterEqual(stopped_at - motion_at, .060)
        self.assertLess(stopped_at - motion_at, .200)
        self.assertFalse(self.client.call("move", direction="left", duration_ms=80, frame_id=frame)["ok"])
        self.assertIsNone(self.client.call("gps")["result"]["gps"])
        self.assertTrue(other.call("stop")["result"]["stop_acknowledged"])
        self.assertFalse(self.client.call("status")["result"]["authorized"])

    def test_responding_rover_not_required_for_last_image(self):
        self.assertTrue(self.client.call("arm")["ok"])
        self.vehicle.online = False
        until(lambda: not self.client.call("status")["result"]["connected"])
        self.assertFalse(self.client.call("status")["result"]["authorized"])
        cached = self.client.call("camera_snapshot")["result"]
        self.assertFalse(cached["live"])
        self.assertTrue(cached["jpeg_base64"])
        self.assertFalse(self.client.call("move", direction="forward", duration_ms=80, frame_id=cached["frame_id"])["ok"])
        self.vehicle.online = True
        until(lambda: self.client.call("camera_snapshot").get("result", {}).get("live"))
        self.assertFalse(self.client.call("status")["result"]["authorized"])
        self.assertFalse(self.client.call("arm")["ok"])
        self.assertFalse(self.motions())

    def test_missing_drive_ack_and_intervention_release_trial(self):
        self.assertTrue(self.client.call("arm")["ok"])
        self.vehicle.ack_drive = False
        data = self.client.call("move", direction="right", duration_ms=60, frame_id=self.frame())
        self.assertFalse(data["ok"])
        self.assertFalse(self.client.call("status")["result"]["authorized"])
        self.vehicle.ack_drive = True
        self.assertFalse(self.client.call("arm")["ok"])
        agent = Client(self.path)
        self.addCleanup(agent.close)
        self.assertTrue(agent.call("arm")["ok"])
        other = Client(self.path)
        self.addCleanup(other.close)
        frame = agent.call("camera_snapshot")["result"]["frame_id"]
        agent.send("move", direction="forward", duration_ms=120, frame_id=frame)
        until(lambda: len(self.motions()) >= 2)
        self.assertTrue(other.call("stop")["result"]["stop_acknowledged"])
        self.assertFalse(agent.read()["ok"])
        self.assertFalse(agent.call("status")["result"]["authorized"])
        self.assertFalse(agent.call("arm")["ok"])


    def start_gps(self, goal):
        self.vehicle.nav = (0, True)
        return until(lambda: self.client.call("gps_plan", **goal).get("result"))

    def test_gps_preview_and_arrival(self):
        goal = {"lat": 0, "lon": .00008}
        preview = self.start_gps(goal)
        self.assertAlmostEqual(preview["plan"]["distance_m"], 8.9, places=1)
        self.assertTrue(preview["ready"])
        self.assertFalse(preview["authorized"])
        self.assertFalse(self.motions())
        self.assertTrue(self.client.call("gps_arm", **goal)["ok"])
        command = self.client.call("gps_plan", **goal)["result"]["command"]
        self.assertEqual(command["direction"], "forward")
        result = self.client.call("gps_move", **command, frame_id=self.frame())
        self.assertTrue(result["ok"], result)
        self.assertGreaterEqual(len(self.motions()), 3)
        self.vehicle.nav = (790, True)
        final = until(lambda: (result if result["arrived"] else None)
                      if (result := self.client.call("gps_plan", **goal).get("result")) else None)
        self.assertEqual(final["arrival_samples"], 3)
        self.assertFalse(self.client.call("status")["result"]["authorized"])

    def test_gps_fix_loss_stops_ongoing_segment(self):
        goal = {"lat": 0, "lon": .00008}
        self.start_gps(goal)
        self.assertTrue(self.client.call("gps_arm", **goal)["ok"])
        command = self.client.call("gps_plan", **goal)["result"]["command"]
        self.client.send("gps_move", **command, frame_id=self.frame())
        until(self.motions)
        self.vehicle.nav = (0, False)
        self.assertFalse(self.client.read()["ok"])
        motion_at = self.motions()[0][0]
        stopped_at = next(t for t, msg in self.vehicle.messages if t >= motion_at and msg == "STOP")
        self.assertLess(stopped_at - motion_at, .45)
        self.assertFalse(self.client.call("status")["result"]["authorized"])


    def test_gps_video_loss_finishes_segment_without_authorizing_next_step(self):
        goal = {"lat": 0, "lon": .00008}
        self.start_gps(goal)
        self.assertTrue(self.client.call("gps_arm", **goal)["ok"])
        command = self.client.call("gps_plan", **goal)["result"]["command"]
        frame = self.frame()
        self.vehicle.video_online = False
        time.sleep(.30)
        self.client.send("gps_move", **command, frame_id=frame)
        until(self.motions)
        result = self.client.read()
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["result"]["stop_acknowledged"])
        self.assertGreaterEqual(result["result"]["elapsed_ms"], 480)
        count = len(self.motions())
        refused = self.client.call("gps_move", **command, frame_id=frame)
        self.assertFalse(refused["ok"])
        self.assertIn("camera unavailable", refused["error"])
        self.assertEqual(len(self.motions()), count)
        self.assertTrue(self.client.call("status")["result"]["authorized"])
        self.vehicle.video_online = True
        fresh = until(lambda: self.client.call("camera_snapshot")["result"].get("live"))
        self.assertTrue(fresh)
        self.assertTrue(self.client.call("gps_move", **command, frame_id=self.frame())["ok"])

    def test_gps_command_ack_loss_stops_ongoing_segment(self):
        goal = {"lat": 0, "lon": .00008}
        self.start_gps(goal)
        self.assertTrue(self.client.call("gps_arm", **goal)["ok"])
        command = self.client.call("gps_plan", **goal)["result"]["command"]
        self.client.send("gps_move", **command, frame_id=self.frame())
        until(self.motions)
        self.vehicle.ack_drive = False
        reply = self.client.read()
        self.assertFalse(reply["ok"])
        self.assertIn("motion response timeout", reply["error"])
        self.assertFalse(self.client.call("status")["result"]["authorized"])
        motion_at = self.motions()[0][0]
        stopped_at = next(t for t, msg in self.vehicle.messages if t >= motion_at and msg == "STOP")
        self.assertLess(stopped_at - motion_at, .45)

    def test_gps_intervention_releases_trial(self):
        goal = {"lat": 0, "lon": .00008}
        self.start_gps(goal)
        self.assertTrue(self.client.call("gps_arm", **goal)["ok"])
        command = self.client.call("gps_plan", **goal)["result"]["command"]
        other = Client(self.path)
        self.addCleanup(other.close)
        self.client.send("gps_move", **command, frame_id=self.frame())
        until(self.motions)
        self.assertTrue(other.call("stop")["result"]["stop_acknowledged"])
        self.assertFalse(self.client.read()["ok"])
        self.assertFalse(self.client.call("status")["result"]["authorized"])

    def test_gps_cli_preview_and_luna_approval(self):
        goal = {"lat": 0, "lon": .00008}
        self.start_gps(goal)
        fake = self.path.parent / "codex-fake"
        fake.write_text("""#!/usr/bin/python3
import json, sys, time
from pathlib import Path
directory = Path(__file__).parent
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    if msg["method"] == "thread/start":
        assert msg["params"]["dynamicTools"] == []
        result = {"thread": {"id": "session"}}
    elif msg["method"] == "turn/start":
        assert msg["params"]["model"] == "gpt-6-luna" and msg["params"]["effort"] == "low"
        assert any(i["type"] == "localImage" for i in msg["params"]["input"])
        if msg["id"] == 11:
            (directory / "second-review").touch()
            deadline = time.monotonic() + 3
            while not (directory / "fix-confirmed").exists():
                assert time.monotonic() < deadline
                time.sleep(.01)
        result = {"turn": {"id": "turn"}}
    else:
        result = {}
    print(json.dumps({"id": msg["id"], "result": result}), flush=True)
    if msg["method"] == "turn/start":
        text = json.dumps({"allow": True, "reason": "模擬車体"})
        print(json.dumps({"method": "item/completed", "params": {"threadId": "session",
            "turnId": "turn", "item": {"type": "agentMessage", "text": text}}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"threadId": "session",
            "turn": {"id": "turn", "status": "completed"}}}), flush=True)
""")
        fake.chmod(0o700)
        cmd = ["python3", str(ROOT / "tools/rover-api/roverctl.py"), "--socket", str(self.path),
               "--log-dir", str(self.path.parent / "logs"), "gps-run", "--lat", "0", "--lon", ".00008"]
        preview = subprocess.run(cmd, capture_output=True, text=True, timeout=5, check=True)
        self.assertEqual(json.loads(preview.stdout)["result"]["plan"]["guidance"], "forward")
        self.assertFalse(any(cmd.startswith("ARM?") for _, cmd in self.vehicle.messages))

        def arrive():
            until(lambda: (fake.parent / "second-review").exists(), 5)
            self.vehicle.nav = (790, True)
            until(lambda: self.client.call("gps_plan", **goal)["result"]["command"] is None)
            (fake.parent / "fix-confirmed").touch()

        observer = threading.Thread(target=arrive, daemon=True)
        observer.start()
        result = subprocess.run(cmd + ["--execute", "--codex", str(fake)],
                                capture_output=True, text=True, timeout=10)
        observer.join(timeout=1)
        self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        self.assertIn("STOP応答: True", result.stdout)
        self.assertIn("停止したまま最新のGPS位置を確認します。", result.stdout)
        self.assertIn("GPS到着", result.stdout)
        self.assertEqual(sum(cmd.startswith("ARM? ") for _, cmd in self.vehicle.messages), 1)


if __name__ == "__main__":
    unittest.main()
