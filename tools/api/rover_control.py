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
        Text command understood by the firmware (e.g., ``\"PING\"``, ``\"DRIVE 120 120\"``).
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


def forward(
    speed: int,
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Drive both wheels forward at the given PWM magnitude (0-255)."""

    pwm = _require_non_negative(speed, "forward speed")
    return send_command(f"DRIVE {pwm} {pwm}", host=host, port=port, timeout=timeout)


def backward(
    speed: int,
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Drive both wheels backward at the given PWM magnitude (0-255)."""

    pwm = _require_non_negative(speed, "backward speed")
    return send_command(f"DRIVE {-pwm} {-pwm}", host=host, port=port, timeout=timeout)


def turn(
    angle: int,
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Pivot in place using a signed angle (-255..255).

    Positive values turn right (left wheel forward, right wheel backward).
    Negative values turn left. Zero becomes a STOP.
    """

    pwm = _clamp_pwm(angle)
    if pwm == 0:
        return stop(host=host, port=port, timeout=timeout)
    return send_command(f"DRIVE {pwm} {-pwm}", host=host, port=port, timeout=timeout)


def stop(
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Halt both wheels."""

    return send_command("STOP", host=host, port=port, timeout=timeout)


def set_motor(
    left: int,
    right: int,
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Directly command left/right wheel PWM (-255..255 each)."""

    l_pwm = _clamp_pwm(left)
    r_pwm = _clamp_pwm(right)
    return send_command(f"DRIVE {l_pwm} {r_pwm}", host=host, port=port, timeout=timeout)
