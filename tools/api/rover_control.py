"""Low-level UDP controls for the FPV rover.

Each helper is a small, synchronous function that can be exposed as a tool
without additional wrapping. All commands default to the control port used
by the firmware (`UDP_PORT` = 8888).
"""

from __future__ import annotations

import logging
import os
import socket
import time
from typing import Optional

from ..control_gate import ControlGate

logger = logging.getLogger(__name__)

# Defaults can be overridden via environment variables when running inside an agent.
DEFAULT_ROVER_HOST = os.getenv("ROVER_HOST", os.getenv("CAR_HOST", ""))
DEFAULT_CTRL_PORT = int(os.getenv("ROVER_CTRL_PORT", os.getenv("CAR_PORT", "8888")))
DEFAULT_TIMEOUT = float(os.getenv("ROVER_CTRL_TIMEOUT", "1.0"))
MAX_PWM = 255


class RoverControlError(RuntimeError):
    """Raised when a control command fails to send or receive a reply."""


def _resolve_target(host: Optional[str], port: Optional[int]) -> tuple[str, int]:
    resolved_host = (host or DEFAULT_ROVER_HOST or "").strip()
    if not resolved_host:
        raise RoverControlError("Rover host is empty; set ROVER_HOST or pass host=\"<ip>\".")

    resolved_port = int(DEFAULT_CTRL_PORT if port is None else port)
    if not (1 <= resolved_port <= 65535):
        raise RoverControlError(f"Invalid UDP port: {resolved_port}")

    return resolved_host, resolved_port


def _clamp_pwm(value: int) -> int:
    return max(-MAX_PWM, min(MAX_PWM, int(value)))


def _require_non_negative(speed: int, name: str) -> int:
    value = int(speed)
    if value < 0:
        raise RoverControlError(f"{name} must be zero or positive (got {speed}).")
    return _clamp_pwm(value)


def send_command(
    command: str,
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
    expect_reply: bool = True,
) -> dict:
    """Send a raw text command to the rover over UDP.

    Parameters
    ----------
    command:
        Text command understood by the firmware (e.g., ``\"PING\"`` or ``\"STOP\"``).
    host, port:
        Override the UDP target. Defaults use ``ROVER_HOST`` / ``ROVER_CTRL_PORT`` env vars.
    timeout:
        Socket timeout in seconds. Defaults to ``ROVER_CTRL_TIMEOUT`` (1.0s).
    expect_reply:
        When True (default), wait for a reply and include it in the result.

    Returns
    -------
    dict
        ``{\"ok\": True, \"sent\": str, \"response\": str | None, \"host\": str, \"port\": int, \"latency_ms\": float}``

    Raises
    ------
    RoverControlError
        When the target is invalid or UDP send/receive fails.
    """

    if not command or not command.strip():
        raise RoverControlError("Command is empty.")

    host, port = _resolve_target(host, port)
    timeout = DEFAULT_TIMEOUT if timeout is None else float(timeout)
    try:
        payload = command.strip().encode("ascii")
    except UnicodeEncodeError as exc:
        raise RoverControlError("Control commands require ASCII.") from exc
    if len(payload) > 127 or any(value < 32 or value > 126 for value in payload):
        raise RoverControlError("Invalid UDP control command length or character.")
    start = time.monotonic()

    logger.debug("sending UDP -> %s:%s '%s'", host, port, command.strip())

    response: Optional[str] = None
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(timeout if expect_reply else 0)
        try:
            sock.connect((host, port))
            sock.send(payload)
        except OSError as exc:
            raise RoverControlError(f"Failed to send UDP to {host}:{port}: {exc}") from exc

        if expect_reply:
            try:
                data = sock.recv(256)
                response = data.decode(errors="replace").strip()
            except socket.timeout:
                raise RoverControlError(f"No reply from rover at {host}:{port} within {timeout:.1f}s.")
            except OSError as exc:
                raise RoverControlError(f"Failed to receive reply from {host}:{port}: {exc}") from exc

    latency_ms = round((time.monotonic() - start) * 1000, 1)
    result = {
        "ok": (not expect_reply or bool(response and not response.startswith("ERR "))),
        "sent": command.strip(),
        "response": response,
        "host": host,
        "port": port,
        "latency_ms": latency_ms,
    }
    return result



class DriveSession:
    """One explicitly armed session on a connected UDP socket.

    Use from a single thread in a with block. Exit sends best-effort STOP.
    The firmware watchdog remains active if commands or STOP are lost.
    """

    def __init__(self, *, host: str | None = None, port: int | None = None,
                 timeout: float | None = None) -> None:
        self.host, self.port = _resolve_target(host, port)
        self.timeout = DEFAULT_TIMEOUT if timeout is None else float(timeout)
        self._socket: socket.socket | None = None
        self._gate = ControlGate()

    def __enter__(self) -> DriveSession:
        if self._socket is not None:
            raise RoverControlError("Session is already open.")
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.connect((self.host, self.port))
        except OSError as exc:
            sock.close()
            raise RoverControlError(f"Could not connect control socket: {exc}") from exc
        self._socket = sock
        return self

    def __exit__(self, *_exc: object) -> None:
        if self._socket is None:
            return
        try:
            if self._gate.armed or self._gate.request:
                self._send("STOP")
        except RoverControlError:
            pass
        finally:
            self._socket.close()
            self._socket = None
            self._gate.reset()

    def _send(self, command: str) -> None:
        if self._socket is None:
            raise RoverControlError("Use DriveSession in a with block.")
        try:
            self._socket.send(command.encode("ascii"))
        except OSError as exc:
            raise RoverControlError(f"Could not send control command: {exc}") from exc

    def _receive(self, deadline: float) -> bytes:
        if self._socket is None:
            raise RoverControlError("Use DriveSession in a with block.")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RoverControlError("Control reply timed out.")
        self._socket.settimeout(remaining)
        try:
            return self._socket.recv(128).strip()
        except OSError as exc:
            raise RoverControlError(f"Could not receive control reply: {exc}") from exc

    def arm(self) -> None:
        """Request a challenge and confirm it after explicit operator consent."""
        if self._gate.armed or self._gate.request:
            raise RoverControlError("Stop the current control session first.")
        sent_confirmation = False
        command = self._gate.step(now=time.monotonic(), video_ok=True, stop=False,
                                  request=True, neutral=True, replies=[])
        try:
            if command is None:
                raise RoverControlError("Could not start ARM.")
            self._send(command)
            deadline = min(self._gate.deadline, time.monotonic() + self.timeout)
            while not self._gate.armed:
                reply = self._receive(deadline)
                if reply.startswith(b"ERR ARM ") or reply == b"ERR SOURCE":
                    raise RoverControlError(reply.decode("ascii", errors="replace"))
                command = self._gate.step(now=time.monotonic(), video_ok=True, stop=False,
                                          request=False, neutral=True, replies=[reply])
                if command == "STOP":
                    raise RoverControlError("ARM confirmation timed out.")
                if command:
                    sent_confirmation = True
                    self._send(command)
        finally:
            if not self._gate.armed:
                self._gate.reset()
                if sent_confirmation:
                    try:
                        self._send("STOP")
                    except RoverControlError:
                        pass

    def drive(self, left: int, right: int) -> dict:
        start = time.monotonic()
        try:
            command = self._gate.drive(left, right)
        except ValueError as exc:
            raise RoverControlError(str(exc)) from exc
        self._send(command)
        if command == "STOP":
            raise RoverControlError("Sequence exhausted. Explicitly arm a new session.")
        _, token, sequence, *_ = command.split()
        expected = f"{token} {sequence}".encode("ascii")
        deadline = start + self.timeout
        while True:
            reply = self._receive(deadline)
            if reply == b"OK DRIVE " + expected:
                break
            if reply == b"ERR SESSION " + expected or reply == b"ERR SOURCE":
                self._gate.reset()
                raise RoverControlError("Control session is no longer valid. Explicitly arm again.")
            if reply == b"ERR ORDER " + expected or reply == b"ERR ARGS":
                raise RoverControlError(reply.decode("ascii", errors="replace"))
        return {"ok": True, "sent": command, "response": reply.decode("ascii"),
                "host": self.host, "port": self.port,
                "latency_ms": round((time.monotonic() - start) * 1000, 1)}

    def stop(self) -> dict:
        """Disarm and send STOP without waiting for a reply."""
        start = time.monotonic()
        self._gate.reset()
        self._send("STOP")
        return {"ok": True, "sent": "STOP", "response": None,
                "host": self.host, "port": self.port,
                "latency_ms": round((time.monotonic() - start) * 1000, 1)}


def forward(speed: int, *, session: DriveSession) -> dict:
    pwm = _require_non_negative(speed, "forward speed")
    return session.drive(pwm, pwm)


def backward(speed: int, *, session: DriveSession) -> dict:
    pwm = _require_non_negative(speed, "backward speed")
    return session.drive(-pwm, -pwm)


def turn(angle: int, *, session: DriveSession) -> dict:
    pwm = _clamp_pwm(angle)
    if pwm == 0:
        return session.stop()
    return session.drive(pwm, -pwm)

def stop(
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Halt both wheels."""

    return send_command("STOP", host=host, port=port, timeout=timeout)



def set_motor(left: int, right: int, *, session: DriveSession) -> dict:
    return session.drive(_clamp_pwm(left), _clamp_pwm(right))
