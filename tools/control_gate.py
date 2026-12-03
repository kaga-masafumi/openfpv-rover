# SPDX-License-Identifier: MIT
"""Local operator consent and video freshness checks for gamepad control."""

VIDEO_TIMEOUT = 0.5
ARM_TIMEOUT = 0.4


class ControlGate:
    def __init__(self) -> None:
        self.armed = False
        self.deadline = 0.0

    def step(self, *, now: float, video_ok: bool, stop: bool, request: bool,
             neutral: bool, replies: list[bytes]) -> str | None:
        for reply in replies:
            if reply in (b"ERR DISARMED", b"ERR SOURCE"):
                self.armed = False
                self.deadline = 0.0
            elif reply == b"OK ARM" and now < self.deadline and neutral and video_ok and not stop:
                self.armed = True
                self.deadline = 0.0

        if not video_ok or stop or (self.deadline and (now >= self.deadline or not neutral)):
            should_stop = self.armed or bool(self.deadline)
            self.armed = False
            self.deadline = 0.0
            return "STOP" if should_stop else None
        if request and neutral and not self.armed and not self.deadline:
            self.deadline = now + ARM_TIMEOUT
            return "ARM"
        return None
