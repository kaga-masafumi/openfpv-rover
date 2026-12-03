# SPDX-License-Identifier: MIT
import os
from pathlib import Path
import subprocess
import unittest

from tools.control_gate import ControlGate
from tools.udp_frames import CHUNK_SIZE, FrameBuffer, HEADER, parse_packet

PEER = ("192.0.2.1", 7777)
OTHER = ("192.0.2.2", 7777)
FIRST = b"\xff\xd8" + b"a" * (CHUNK_SIZE - 2)
LAST = b"b\xff\xd9"
JPEG = FIRST + LAST


def packet(frame, index=0, count=1, payload=JPEG[:2] + JPEG[-2:]):
    return HEADER.pack(frame, index, count, len(payload), 0, 0) + payload


class FrameTest(unittest.TestCase):
    def setUp(self):
        self.buffer = FrameBuffer(max_frames=2, gc_seconds=0.5)

    def add(self, data, now=0.0, peer=PEER):
        return self.buffer.add_datagram(data, peer, now=now)

    def test_firmware_wire_format(self):
        executable = os.environ.get("ROVER_PROTOCOL_TEST")
        if not executable:
            self.skipTest("ROVER_PROTOCOL_TEST points to the compiled C++ test")
        data = subprocess.check_output([Path(executable).resolve(), "wire"])
        self.assertEqual(self.add(data), (65535, b"\xff\xd8\xff\xd9"))

    def test_order_duplicate_and_source(self):
        last = packet(1, 1, 2, LAST)
        first = packet(1, 0, 2, FIRST)
        self.assertIsNone(self.add(last))
        self.assertIsNone(self.add(last))
        self.assertIsNone(self.add(first, peer=OTHER))
        self.assertEqual(self.add(first), (1, JPEG))
        self.assertIsNone(self.add(first))
        self.assertIsNone(self.add(last))

    def test_missing_late_and_expired(self):
        self.assertIsNone(self.add(packet(10, 0, 2, FIRST)))
        self.assertEqual(self.add(packet(11))[0], 11)
        self.assertIsNone(self.add(packet(10, 1, 2, LAST), 0.1))
        self.assertIsNone(self.add(packet(12, 0, 2, FIRST), 0.2))
        self.assertIsNone(self.add(packet(12, 1, 2, LAST), 0.7))

    def test_wrap_reorder_and_restart(self):
        self.assertEqual(self.add(packet(65535))[0], 65535)
        self.assertEqual(self.add(packet(0), 0.1)[0], 0)
        self.assertIsNone(self.add(packet(65534), 0.2))
        self.assertIsNone(self.add(packet(1), 0.2, peer=OTHER))
        self.assertEqual(self.add(packet(1), 0.7, peer=OTHER)[0], 1)

    def test_malformed(self):
        good = packet(1)
        for data in (
            b"", good[:15], good[:-1], good + b"extra", packet(1, 1),
            packet(1, 0, 0), packet(1, 0, 513, FIRST), packet(1, 0, 2),
            packet(1, payload=b"a" * 1401), good[:8] + b"\x01" + good[9:],
        ):
            with self.subTest(size=len(data)):
                self.assertIsNone(parse_packet(data))
        self.assertIsNone(self.add(packet(1, payload=b"not JPEG")))

    def test_capacity_and_conflicting_count(self):
        for frame in range(50):
            self.assertIsNone(self.add(packet(frame, 0, 2, FIRST)))
        self.assertEqual(len(self.buffer.frames), 2)
        self.assertIsNone(self.add(packet(49, 0, 3, FIRST)))
        self.assertEqual(self.add(packet(49, 1, 2, LAST)), (49, JPEG))


class GateTest(unittest.TestCase):
    def setUp(self):
        self.gate = ControlGate()

    def step(self, now, **overrides):
        args = dict(now=now, video_ok=True, stop=False, request=False, neutral=True, replies=[])
        return self.gate.step(**(args | overrides))

    def test_stale_video_and_recovery(self):
        self.assertIsNone(self.step(0, request=True, video_ok=False))
        self.assertEqual(self.step(1, request=True), "ARM")
        self.assertIsNone(self.step(1.1, replies=[b"OK ARM"]))
        self.assertTrue(self.gate.armed)
        self.assertEqual(self.step(1.6, video_ok=False, neutral=False), "STOP")
        self.assertIsNone(self.step(2, neutral=False, replies=[b"OK ARM"]))
        self.assertFalse(self.gate.armed)
        self.assertEqual(self.step(3, request=True), "ARM")

    def test_arm_requires_neutral_and_fresh_ack(self):
        self.assertIsNone(self.step(0, neutral=False, request=True))
        self.assertEqual(self.step(1, request=True), "ARM")
        self.assertEqual(self.step(1.1, neutral=False, replies=[b"OK ARM"]), "STOP")
        self.assertFalse(self.gate.armed)
        self.assertEqual(self.step(2, request=True), "ARM")
        self.assertEqual(self.step(2.5, replies=[b"OK ARM"]), "STOP")
        self.assertFalse(self.gate.armed)

    def test_disarmed_reply_and_stop_button(self):
        self.assertEqual(self.step(1, request=True), "ARM")
        self.step(1.1, replies=[b"OK ARM"])
        self.step(2, replies=[b"ERR DISARMED"])
        self.assertFalse(self.gate.armed)
        self.assertIsNone(self.step(2.1))
        self.assertEqual(self.step(3, request=True), "ARM")
        self.step(3.1, replies=[b"OK ARM"])
        self.assertEqual(self.step(3.2, stop=True), "STOP")
        self.assertFalse(self.gate.armed)
