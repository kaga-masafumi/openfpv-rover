"""Status helpers for the FPV rover (reachability, camera stream, telemetry stubs)."""

from __future__ import annotations

import logging
import os
import re
import socket
import time
from typing import Optional

from ..udp_frames import parse_packet
from .rover_control import (
    DEFAULT_CTRL_PORT,
    DEFAULT_ROVER_HOST,
    DEFAULT_TIMEOUT,
    RoverControlError,
    send_command,
)

logger = logging.getLogger(__name__)

DEFAULT_VIDEO_PORT = int(os.getenv("ROVER_VIDEO_PORT", os.getenv("VIDEO_PORT", "5000")))
DEFAULT_VIDEO_HOST = os.getenv("ROVER_VIDEO_HOST", "0.0.0.0")
IMU_REPLY_RE = re.compile(
    r"IMU\s+AX=([+-]?\d+(?:\.\d+)?)\s+AY=([+-]?\d+(?:\.\d+)?)\s+AZ=([+-]?\d+(?:\.\d+)?)"
    r"\s+\|A\|=([+-]?\d+(?:\.\d+)?)\s+GX=([+-]?\d+(?:\.\d+)?)\s+GY=([+-]?\d+(?:\.\d+)?)"
    r"\s+GZ=([+-]?\d+(?:\.\d+)?)",
    re.IGNORECASE,
)


def ping(
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Send a PING control packet and report the rover's reply."""

    resolved_host = host or DEFAULT_ROVER_HOST
    resolved_port = int(port or DEFAULT_CTRL_PORT)
    try:
        result = send_command("PING", host=resolved_host, port=resolved_port, timeout=timeout or DEFAULT_TIMEOUT)
        reply = (result.get("response") or "").upper()
        result["ok"] = reply.startswith("PONG")
        if not result["ok"]:
            result["error"] = f"Unexpected reply: {result.get('response')!r}"
        return result
    except RoverControlError as exc:
        logger.warning("Ping failed: %s", exc)
        return {"ok": False, "error": str(exc), "host": resolved_host, "port": resolved_port}


def network_status(
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Check UDP reachability and basic addressing info."""

    resolved_host = host or DEFAULT_ROVER_HOST
    resolved_port = int(port or DEFAULT_CTRL_PORT)
    timeout = DEFAULT_TIMEOUT if timeout is None else float(timeout)

    status: dict[str, object] = {"host": resolved_host, "port": resolved_port}
    try:
        resolved_ip = socket.gethostbyname(resolved_host)
        status["resolved_ip"] = resolved_ip
    except socket.gaierror as exc:
        status.update({"ok": False, "error": f"DNS resolution failed for {resolved_host}: {exc}"})
        return status

    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect((status["resolved_ip"], resolved_port))
            status["local_ip"] = probe.getsockname()[0]
    except OSError as exc:
        status["local_ip_error"] = str(exc)

    ping_result = ping(host=status["resolved_ip"], port=resolved_port, timeout=timeout)
    status["ping"] = ping_result
    status["ok"] = bool(ping_result.get("ok"))
    if not status["ok"] and "error" not in status:
        status["error"] = ping_result.get("error", "Ping failed")
    return status


def camera_status(
    *,
    host: Optional[str] = None,
    ctrl_port: Optional[int] = None,
    video_host: Optional[str] = None,
    video_port: Optional[int] = None,
    timeout: float = 2.0,
) -> dict:
    """Listen for a single UDP MJPEG packet to confirm the camera stream is live."""

    ctrl_host = host or DEFAULT_ROVER_HOST
    if not ctrl_host:
        return {"ok": False, "error": "Rover host required"}
    try:
        rover_ip = socket.gethostbyname(ctrl_host)
    except OSError as exc:
        return {"ok": False, "error": str(exc)}
    ctrl_port = int(ctrl_port or DEFAULT_CTRL_PORT)
    listen_host = video_host or DEFAULT_VIDEO_HOST
    listen_port = int(video_port or DEFAULT_VIDEO_PORT)

    result: dict[str, object] = {
        "host": ctrl_host,
        "ctrl_port": ctrl_port,
        "video_host": listen_host,
        "video_port": listen_port,
    }

    # Send a PING to register our IP as the stream target (firmware uses last control sender).
    ping_result = ping(host=ctrl_host, port=ctrl_port, timeout=timeout)
    result["ctrl_ok"] = bool(ping_result.get("ok"))
    result["ping"] = ping_result
    if not ping_result.get("ok"):
        result.update({"ok": False, "error": "Control channel not reachable"})
        return result

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.bind((listen_host, listen_port))
        sock.settimeout(0.5)
    except OSError as exc:
        sock.close()
        result.update({"ok": False, "error": f"Failed to bind {listen_host}:{listen_port}: {exc}"})
        return result

    packet_info: Optional[dict[str, object]] = None
    deadline = time.monotonic() + timeout
    try:
        while time.monotonic() < deadline:
            try:
                data, remote = sock.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError as exc:
                result.update({"ok": False, "error": f"Receive failed: {exc}"})
                return result

            if remote[0] != rover_ip:
                continue
            parsed = parse_packet(data)
            if parsed is None:
                continue
            frame_id, packet_id, total_packets, payload = parsed

            packet_info = {
                "remote": {"ip": remote[0], "port": remote[1]},
                "frame_id": frame_id,
                "packet_id": packet_id,
                "total_packets": total_packets,
                "data_len": len(payload),
            }
            break
    finally:
        sock.close()

    if packet_info:
        result.update(packet_info)
        result["ok"] = True
    else:
        result.update({"ok": False, "error": f"No video packets within {timeout:.1f}s"})
    return result


def imu_status(
    *,
    host: Optional[str] = None,
    port: Optional[int] = None,
    timeout: Optional[float] = None,
) -> dict:
    """Query the rover IMU sample via the UDP `IMU` command."""

    resolved_host = host or DEFAULT_ROVER_HOST
    resolved_port = int(port or DEFAULT_CTRL_PORT)
    resolved_timeout = timeout if timeout is not None else DEFAULT_TIMEOUT

    try:
        result = send_command(
            "IMU",
            host=resolved_host,
            port=resolved_port,
            timeout=resolved_timeout,
        )
    except RoverControlError as exc:
        logger.warning("IMU status failed: %s", exc)
        return {"ok": False, "error": str(exc), "host": resolved_host, "port": resolved_port}

    response = (result.get("response") or "").strip()
    if not response:
        return {
            "ok": False,
            "error": "Empty reply to IMU command",
            "host": resolved_host,
            "port": resolved_port,
        }
    if response.upper().startswith("ERR"):
        return {
            "ok": False,
            "error": response,
            "host": resolved_host,
            "port": resolved_port,
            "response": response,
        }

    match = IMU_REPLY_RE.search(response)
    if not match:
        return {
            "ok": False,
            "error": f"Unexpected IMU reply: {response!r}",
            "host": resolved_host,
            "port": resolved_port,
            "response": response,
        }

    ax, ay, az, amag, gx, gy, gz = (float(v) for v in match.groups())
    return {
        "ok": True,
        "host": resolved_host,
        "port": resolved_port,
        "response": response,
        "accel": {"x_g": ax, "y_g": ay, "z_g": az, "mag_g": amag},
        "gyro": {"x_dps": gx, "y_dps": gy, "z_dps": gz},
        "latency_ms": result.get("latency_ms"),
    }
