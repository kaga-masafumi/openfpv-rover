# SPDX-License-Identifier: Apache-2.0
import os
from pathlib import Path
from queue import Queue
import subprocess
import unittest

from tools.control_gate import ControlGate, MAX_SEQUENCE
from tools.udp_frames import CHUNK_SIZE, FrameBuffer, HEADER, parse_packet, publish_latest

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

    def test_completion_time_excludes_delay_before_reassembly(self):
        first = packet(20, 0, 2, FIRST)
        last = packet(20, 1, 2, LAST)
        self.assertIsNone(self.add(first, now=10.0))
        self.assertEqual(self.add(last, now=10.25), (20, JPEG))
        self.assertEqual(self.buffer.last, (PEER, 20, 10.25))

    def test_same_frame_can_be_accepted_after_idle_reset(self):
        frame = packet(42)
        self.assertEqual(self.add(frame, now=1.0)[0], 42)
        self.assertIsNone(self.add(frame, now=1.25))
        self.assertEqual(self.add(frame, now=1.5)[0], 42)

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


class LatestFrameTest(unittest.TestCase):
    def test_latest_decoded_frame_replaces_queued_frame(self):
        slot = Queue(maxsize=1)
        for frame in (101, 102, 103):
            publish_latest(slot, frame)
        self.assertEqual(slot.get_nowait(), 103)
        self.assertTrue(slot.empty())


class GateTest(unittest.TestCase):
    token = b"A" * 32

    def setUp(self):
        self.gate = ControlGate()

    def step(self, now, **overrides):
        args = dict(now=now, video_ok=True, stop=False, request=False, neutral=True, replies=[])
        return self.gate.step(**(args | overrides))

    def begin(self, now):
        poll = self.step(now, request=True)
        self.assertTrue(poll.startswith("ARM? "))
        return poll.split()[1].encode("ascii")

    def challenge(self, now, request, token=None):
        token = token or self.token
        return self.step(now, replies=[b"CHALLENGE " + request + b" " + token])

    def ack(self, request, token=None):
        return b"OK ARM " + request + b" " + (token or self.token)

    def arm(self, now):
        request = self.begin(now)
        self.assertEqual(self.challenge(now + 0.05, request).encode("ascii"),
                         b"ARM " + request + b" " + self.token)
        self.assertIsNone(self.step(now + 0.1, replies=[self.ack(request)]))
        self.assertTrue(self.gate.armed)

    def test_stale_video_and_recovery(self):
        self.assertIsNone(self.step(0, request=True, video_ok=False))
        self.arm(1)
        self.assertEqual(self.step(1.6, video_ok=False, neutral=False), "STOP")
        self.assertIsNone(self.step(2, neutral=False))
        self.assertFalse(self.gate.armed)
        self.begin(3)

    def test_arm_requires_neutral_and_fresh_ack(self):
        self.assertIsNone(self.step(0, neutral=False, request=True))
        request = self.begin(1)
        self.challenge(1.05, request)
        self.assertEqual(self.step(1.1, neutral=False, replies=[self.ack(request)]), "STOP")
        request = self.begin(2)
        self.challenge(2.05, request)
        self.assertEqual(self.step(2.5, replies=[self.ack(request)]), "STOP")
        self.assertFalse(self.gate.armed)

    def test_old_arm_ack_and_challenge_are_ignored(self):
        old = self.begin(1)
        self.challenge(1.05, old)
        self.assertEqual(self.step(1.1, stop=True, replies=[self.ack(old)]), "STOP")
        self.assertIsNone(self.step(1.2, replies=[self.ack(old)]))
        new = self.begin(2)
        self.assertNotEqual(old, new)
        self.assertIsNone(self.challenge(2.05, old))
        new_token = b"B" * 32
        self.assertIsNotNone(self.challenge(2.1, new, new_token))
        self.assertIsNone(self.challenge(2.15, new, new_token))
        self.assertIsNone(self.step(2.2, replies=[self.ack(old), self.ack(new)]))
        self.assertFalse(self.gate.armed)
        self.assertIsNone(self.step(2.25, replies=[self.ack(new, new_token)]))
        self.assertTrue(self.gate.armed)

    def test_arm_processing_prioritizes_stop(self):
        request = self.begin(1)
        reply = b"CHALLENGE " + request + b" " + self.token
        self.assertEqual(self.step(1.1, replies=[reply], request=True, stop=True), "STOP")
        self.assertIsNone(self.step(1.2, replies=[reply, self.ack(request)]))
        self.assertFalse(self.gate.armed)

    def test_old_session_reply_does_not_disarm_current_session(self):
        self.arm(1)
        self.assertIsNone(self.step(1.2, replies=[b"ERR SESSION " + b"B" * 32 + b" 1"]))
        self.assertTrue(self.gate.armed)
        self.assertEqual(self.step(1.3, replies=[b"ERR SESSION " + self.token + b" 1"]), "STOP")
        self.assertFalse(self.gate.armed)

    def test_sequence_increases_and_never_wraps(self):
        self.arm(1)
        token = self.token.decode("ascii")
        self.assertEqual(self.gate.drive(10, 20), f"DRIVE {token} 1 10 20")
        self.assertEqual(self.gate.drive(10, 20), f"DRIVE {token} 2 10 20")
        self.gate.sequence = MAX_SEQUENCE - 1
        self.assertEqual(self.gate.drive(0, 0), f"DRIVE {token} {MAX_SEQUENCE} 0 0")
        self.assertEqual(self.gate.drive(0, 0), "STOP")
        self.assertFalse(self.gate.armed)
        with self.assertRaises(ValueError):
            self.gate.drive(10, 20)


class DriveSessionTest(unittest.TestCase):
    def test_explicit_arm_drive_and_stop_on_context_exit(self):
        from unittest.mock import patch
        from tools.api import DriveSession, forward
        from tools.api.rover_control import RoverControlError

        token = b"C" * 32
        pending = []
        commands = []

        def on_send(command):
            commands.append(command)
            fields = command.split()
            if fields[0] == b"ARM?":
                pending.append(b"CHALLENGE " + fields[1] + b" " + token)
            elif fields[0] == b"ARM":
                self.assertEqual(fields[2], token)
                pending.append(b"OK ARM " + b" ".join(fields[1:]))
            elif fields[0] == b"DRIVE":
                pending.append(b"OK DRIVE " + token + b" 99")  # Unrelated reply.
                pending.append(b"OK DRIVE " + b" ".join(fields[1:3]))

        with patch("tools.api.rover_control.socket.socket") as factory:
            sock = factory.return_value
            sock.send.side_effect = on_send
            sock.recv.side_effect = lambda _size: pending.pop(0)
            with DriveSession(host="192.0.2.1") as session:
                with self.assertRaises(RoverControlError):
                    forward(30, session=session)
                self.assertEqual(commands, [])
                session.arm()
                self.assertEqual(forward(30, session=session)["response"],
                                 f"OK DRIVE {token.decode('ascii')} 1")
            self.assertEqual(commands[-1], b"STOP")
            sock.close.assert_called_once()
