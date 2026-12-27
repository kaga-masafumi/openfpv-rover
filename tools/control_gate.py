# SPDX-License-Identifier: Apache-2.0
"""Shared control-session state for the gamepad and synchronous tools."""

import re
import secrets

VIDEO_TIMEOUT = 0.5
ARM_TIMEOUT = 0.4
MAX_SEQUENCE = (1 << 32) - 1
TOKEN = re.compile(rb"[0-9A-F]{32}")


class ControlGate:
    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.request = b""
        self.challenge = b""
        self.session = b""
        self.deadline = 0.0
        self.sequence = 0

    @property
    def armed(self) -> bool:
        return bool(self.session)

    def step(self, *, now: float, video_ok: bool, stop: bool, request: bool,
             neutral: bool, replies: list[bytes]) -> str | None:
        # Cancel before handling replies. A STOP or loss of consent always wins.
        if not video_ok or stop or (self.request and (now >= self.deadline or not neutral)):
            should_stop = bool(self.session or self.request)
            self.reset()
            return "STOP" if should_stop else None

        for reply in replies:
            parts = reply.split()
            if self.session and parts[:3] == [b"ERR", b"SESSION", self.session]:
                self.reset()
                return "STOP"
            if reply == b"ERR SOURCE" and (self.armed or self.request):
                self.reset()
                return "STOP"
            if (self.request and self.challenge
                    and parts == [b"OK", b"ARM", self.request, self.challenge]):
                self.session = self.challenge
                self.request = self.challenge = b""
                self.deadline = 0.0
            elif (self.request and not self.challenge and len(parts) == 3
                  and parts[:2] == [b"CHALLENGE", self.request] and TOKEN.fullmatch(parts[2])):
                self.challenge = parts[2]
                return f"ARM {self.request.decode('ascii')} {self.challenge.decode('ascii')}"

        if request and neutral and not self.armed and not self.request:
            self.request = secrets.token_hex(16).upper().encode("ascii")
            self.deadline = now + ARM_TIMEOUT
            return f"ARM? {self.request.decode('ascii')}"
        return None

    def drive(self, left: int, right: int) -> str:
        if not self.armed:
            raise ValueError("An explicitly armed control session is required.")
        if not all(isinstance(pwm, int) and -255 <= pwm <= 255 for pwm in (left, right)):
            raise ValueError("PWM values must be integers in -255..255.")
        if self.sequence == MAX_SEQUENCE:
            self.reset()
            return "STOP"
        self.sequence += 1
        return f"DRIVE {self.session.decode('ascii')} {self.sequence} {left} {right}"
