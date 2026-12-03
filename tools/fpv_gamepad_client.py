#!/usr/bin/env python3
"""
FPV viewer + USB gamepad controller for the Seeed XIAO smart car.

Receives MJPEG video over UDP (port 5000 by default) while reading a USB
gamepad via pygame and streaming DRIVE/STOP commands to the car over UDP
port 8888. Designed to stay compatible with the existing UDP protocol.
"""

from __future__ import annotations

import argparse
import json
import queue
import re
import socket
import signal
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import cv2
import numpy as np
import pygame


if __package__:
    from .control_gate import ControlGate, VIDEO_TIMEOUT
    from .udp_frames import FrameBuffer
else:
    from control_gate import ControlGate, VIDEO_TIMEOUT
    from udp_frames import FrameBuffer

SOCKET_RECV_SIZE = 2048
MAX_PWM = 255
GAMEPAD_CONFIG_PATH = Path.home() / ".config/fpv_rover/gamepad.json"
DEFAULT_TELEMETRY_HOST = "0.0.0.0"
DEFAULT_TELEMETRY_PORT = 8890


def load_gamepad_mapping(path: Path = GAMEPAD_CONFIG_PATH) -> Optional[Dict[str, Any]]:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except OSError as exc:
        print(f"[joy] Failed to read mapping {path}: {exc}")
        return None

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        print(f"[joy] Invalid mapping JSON ({path}): {exc}")
        return None

    return data if isinstance(data, dict) else None


@dataclass
class FrameResult:
    received_at: float
    image: np.ndarray
    remote: Tuple[str, int]
    fps: float


class VideoRecorder:
    """Feed MJPEG frames to an FFmpeg process that writes MP4 files."""

    def __init__(self, directory: Path) -> None:
        self.directory = directory
        self.directory.mkdir(parents=True, exist_ok=True)
        timestamp = time.strftime("%Y%m%d_%H%M%S")
        self.output_path = self.directory / f"record_{timestamp}.mp4"
        self._proc: subprocess.Popen[bytes] | None = None
        self._writer_thread: threading.Thread | None = None
        self._log_thread: threading.Thread | None = None
        self._queue: queue.Queue[bytes | None] = queue.Queue(maxsize=64)
        self._active = False
        self._dropped = 0
        self._start_process()

    def _start_process(self) -> None:
        cmd = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "warning",
            "-f",
            "mjpeg",
            "-i",
            "-",
            "-an",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-tune",
            "zerolatency",
            "-pix_fmt",
            "yuv420p",
            str(self.output_path),
        ]
        try:
            self._proc = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
        except FileNotFoundError:
            print("[record] ffmpeg not found; recording disabled.")
            self._proc = None
            return

        assert self._proc.stdin is not None
        self._active = True
        self._writer_thread = threading.Thread(target=self._writer_loop, daemon=True)
        self._writer_thread.start()
        self._log_thread = threading.Thread(target=self._log_loop, daemon=True)
        self._log_thread.start()
        print(f"[record] Recording to {self.output_path}")

    @property
    def active(self) -> bool:
        return self._active and self._proc is not None

    def enqueue(self, jpeg: bytes) -> None:
        if not self.active:
            return
        try:
            self._queue.put_nowait(jpeg)
        except queue.Full:
            self._dropped += 1
            if self._dropped % 120 == 1:
                print(f"[record] Dropping frames (queue full). Dropped={self._dropped}")

    def stop(self) -> None:
        if not self._proc:
            return
        if self._active:
            self._active = False
            try:
                self._queue.put(None, timeout=1)
            except queue.Full:
                pass
            if self._writer_thread:
                self._writer_thread.join(timeout=2)
        if self._proc.stdin:
            try:
                self._proc.stdin.close()
            except OSError:
                pass
        try:
            self._proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self._proc.kill()
        if self._log_thread and self._proc.stdout:
            self._proc.stdout.close()
            self._log_thread.join(timeout=1)
        print(f"[record] Saved {self.output_path} (exit={self._proc.returncode})")

    def _writer_loop(self) -> None:
        assert self._proc and self._proc.stdin
        stdin = self._proc.stdin
        while True:
            frame = self._queue.get()
            if frame is None:
                break
            if not self._active:
                continue
            try:
                stdin.write(frame)
            except (BrokenPipeError, OSError):
                self._active = False
                break
        try:
            stdin.flush()
        except OSError:
            pass

    def _log_loop(self) -> None:
        if not self._proc or not self._proc.stdout:
            return
        stdout = self._proc.stdout
        while True:
            line = stdout.readline()
            if not line:
                break
            try:
                decoded = line.decode("utf-8", errors="replace").strip()
            except AttributeError:
                decoded = line.strip()
            if decoded:
                print(f"[record] ffmpeg: {decoded}")


class SignalMonitor:
    """Polls iw/ip neigh to sample RSSI for the rover connection."""

    def __init__(self, iface: str, interval: float = 2.0) -> None:
        self.iface = iface
        self.interval = interval
        self._target_ip: Optional[str] = None
        self._target_mac: Optional[str] = None
        self._latest_rssi: Optional[int] = None
        self._latest_tx: Optional[str] = None
        self._latest_rx: Optional[str] = None
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread:
            self._thread.join(timeout=2)

    def update_remote_ip(self, ip: str) -> None:
        with self._lock:
            if ip != self._target_ip:
                self._target_ip = ip
                self._target_mac = None

    def get_overlay(self) -> Optional[str]:
        with self._lock:
            if self._latest_rssi is None:
                return None
            parts = [f"RSSI:{self._latest_rssi} dBm"]
            if self._latest_tx:
                parts.append(f"TX:{self._latest_tx}")
            if self._latest_rx:
                parts.append(f"RX:{self._latest_rx}")
            return "  ".join(parts)

    # ------------------------------------------------------------------ internals
    def _run(self) -> None:
        while not self._stop_event.is_set():
            target_ip = self._target_ip
            mac = self._target_mac
            if target_ip and not mac:
                mac = self._resolve_mac(target_ip)
                with self._lock:
                    self._target_mac = mac
            if mac:
                rssi, tx, rx = self._read_station(mac)
                with self._lock:
                    self._latest_rssi = rssi
                    self._latest_tx = tx
                    self._latest_rx = rx
            self._stop_event.wait(self.interval)

    def _resolve_mac(self, ip: str) -> Optional[str]:
        cmd = ["ip", "neigh", "show", ip]
        result = self._run_cmd(cmd)
        if result:
            match = re.search(r"lladdr\s+([0-9a-f:]{17})", result, re.IGNORECASE)
            if match:
                return match.group(1).lower()
        # fallback to arp
        result = self._run_cmd(["arp", "-n", ip])
        if result:
            match = re.search(r"([0-9a-f]{2}(?::[0-9a-f]{2}){5})", result, re.IGNORECASE)
            if match:
                return match.group(1).lower()
        return None

    def _read_station(self, mac: str) -> tuple[Optional[int], Optional[str], Optional[str]]:
        cmd = ["iw", "dev", self.iface, "station", "get", mac]
        result = self._run_cmd(cmd)
        if not result:
            return None, None, None
        rssi = None
        tx = None
        rx = None
        match = re.search(r"signal:\s*(-?\d+)\s*dBm", result)
        if match:
            rssi = int(match.group(1))
        tx_match = re.search(r"tx bitrate:\s*([\w\.]+)\s*(Mbit/s|Kbit/s)?", result)
        if tx_match:
            tx = tx_match.group(1)
            unit = tx_match.group(2)
            if unit:
                tx += unit.replace("bit/s", "bps")
        rx_match = re.search(r"rx bitrate:\s*([\w\.]+)\s*(Mbit/s|Kbit/s)?", result)
        if rx_match:
            rx = rx_match.group(1)
            unit = rx_match.group(2)
            if unit:
                rx += unit.replace("bit/s", "bps")
        return rssi, tx, rx

    def _run_cmd(self, cmd: list[str]) -> Optional[str]:
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=2)
        except FileNotFoundError:
            return None
        except subprocess.TimeoutExpired:
            return None
        if proc.returncode != 0:
            return None
        return proc.stdout


@dataclass
class TelemetrySnapshot:
    rssi: Optional[int]
    age: float


class TelemetryState:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._rssi: Optional[int] = None
        self._ts: float = 0.0

    def update_rssi(self, rssi: int) -> None:
        with self._lock:
            self._rssi = rssi
            self._ts = time.time()

    def snapshot(self) -> TelemetrySnapshot:
        now = time.time()
        with self._lock:
            age = now - self._ts if self._ts else float("inf")
            return TelemetrySnapshot(self._rssi, age)


class TelemetryReceiver(threading.Thread):
    """Listens for telemetry UDP packets (RSSI) sent by the rover."""

    def __init__(self, host: str, port: int, state: TelemetryState) -> None:
        super().__init__(daemon=True)
        self._addr = (host, port)
        self._state = state
        self._stop_event = threading.Event()
        self._sock: Optional[socket.socket] = None

    def stop(self) -> None:
        self._stop_event.set()
        if self._sock:
            try:
                self._sock.close()
            except OSError:
                pass

    def run(self) -> None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        except OSError:
            pass
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
        except (AttributeError, OSError):
            pass
        try:
            sock.bind(self._addr)
        except OSError as exc:
            print(f"[tel] Failed to bind telemetry on {self._addr[0]}:{self._addr[1]}: {exc}")
            return

        self._sock = sock
        print(f"[tel] Listening for telemetry on UDP {self._addr[0]}:{self._addr[1]}")

        while not self._stop_event.is_set():
            try:
                data, _remote = sock.recvfrom(512)
            except OSError:
                break
            try:
                text = data.decode(errors="ignore")
            except UnicodeDecodeError:
                continue
            for raw in text.splitlines():
                line = raw.strip()
                if not line:
                    continue
                match = re.search(r"RSSI\s+([+-]?\d+)", line, re.IGNORECASE)
                if match:
                    self._state.update_rssi(int(match.group(1)))

        try:
            sock.close()
        except OSError:
            pass


class UdpVideoReceiver(threading.Thread):
    """Background thread that listens for MJPEG frames and pushes the newest one to a queue."""

    def __init__(
        self,
        host: str,
        port: int,
        frame_queue: queue.Queue["FrameResult"],
        rotate: int,
        rover_ip: str,
        flip: Optional[str],
        recorder: Optional[VideoRecorder] = None,
    ) -> None:
        super().__init__(daemon=True)
        self._addr = (host, port)
        self._queue = frame_queue
        self._rotate = rotate
        self._rover_ip = rover_ip
        self._flip = flip
        self._stop_event = threading.Event()
        self._fb = FrameBuffer()
        self._sock: Optional[socket.socket] = None
        self._fps = 0.0
        self._recorder = recorder

    def stop(self) -> None:
        self._stop_event.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass

    def run(self) -> None:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.bind(self._addr)
            sock.settimeout(0.2)
            self._sock = sock
            self._receive(sock)

    def _receive(self, sock: socket.socket) -> None:
        print(f"[video] Listening on UDP {self._addr[0]}:{self._addr[1]}")

        frame_count = 0
        last_fps_time = time.time()

        while not self._stop_event.is_set():
            try:
                data, remote = sock.recvfrom(SOCKET_RECV_SIZE)
            except socket.timeout:
                continue
            except OSError:
                break

            if remote[0] != self._rover_ip:
                continue
            received_at = time.monotonic()
            assembled = self._fb.add_datagram(data, remote)
            if assembled is None:
                continue
            _frame_id, jpeg = assembled

            if self._recorder and self._recorder.active:
                self._recorder.enqueue(jpeg)

            try:
                img = cv2.imdecode(np.frombuffer(jpeg, dtype=np.uint8), cv2.IMREAD_COLOR)
            except cv2.error:
                continue
            if img is None:
                continue

            if self._rotate:
                rotate_flags = {
                    90: cv2.ROTATE_90_CLOCKWISE,
                    180: cv2.ROTATE_180,
                    270: cv2.ROTATE_90_COUNTERCLOCKWISE,
                }
                img = cv2.rotate(img, rotate_flags[self._rotate])

            if self._flip:
                flip_code = {"horizontal": 1, "vertical": 0, "both": -1}[self._flip]
                img = cv2.flip(img, flip_code)

            frame_count += 1
            now = time.time()
            fps = self._fps
            if now - last_fps_time >= 1.0:
                fps = frame_count / (now - last_fps_time)
                self._fps = fps
                frame_count = 0
                last_fps_time = now

            result = FrameResult(received_at=received_at, image=img, remote=(remote[0], remote[1]), fps=fps)
            try:
                self._queue.put_nowait(result)
            except queue.Full:
                try:
                    self._queue.get_nowait()
                except queue.Empty:
                    pass
                try:
                    self._queue.put_nowait(result)
                except queue.Full:
                    pass



def clamp_int(value: float, limit: int = MAX_PWM) -> int:
    return int(max(-limit, min(limit, round(value))))


def apply_deadzone(value: float, deadzone: float) -> float:
    return 0.0 if abs(value) < deadzone else max(-1.0, min(1.0, value))


def mix_axes(throttle: float, steer: float) -> Tuple[float, float]:
    left = throttle + steer
    right = throttle - steer
    scale = max(1.0, abs(left), abs(right))
    return left / scale, right / scale


def resolve_deadzone(raw: Any, default: float) -> float:
    try:
        return max(0.0, min(1.0, float(raw)))
    except (TypeError, ValueError):
        return default


def maybe_send_command(
    sock: socket.socket,
    addr: Tuple[str, int],
    payload: str,
    last_payload: Optional[str],
    last_time: float,
    min_interval: float,
) -> Tuple[str, float]:
    now = time.monotonic()
    if payload != last_payload or (now - last_time) >= min_interval:
        sock.sendto(payload.encode("ascii"), addr)
        return payload, now
    return last_payload or payload, last_time


def init_joystick(index: int) -> pygame.joystick.Joystick:
    pygame.joystick.init()
    count = pygame.joystick.get_count()
    if count == 0:
        raise RuntimeError("No joysticks detected. Connect a USB gamepad and try again.")
    if index >= count:
        raise RuntimeError(f"Joystick #{index} not found (detected: 0..{count - 1}).")

    joystick = pygame.joystick.Joystick(index)
    joystick.init()
    print(
        f"[joy] Using joystick #{index}: {joystick.get_name()} "
        f"(axes={joystick.get_numaxes()}, buttons={joystick.get_numbuttons()})"
    )
    return joystick


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--video-host", default="0.0.0.0", help="UDP bind host for MJPEG (default: %(default)s)")
    parser.add_argument(
        "--video-port",
        type=int,
        default=5000,
        help="UDP port for MJPEG stream (default: %(default)s)",
    )
    parser.add_argument(
        "--no-video",
        action="store_true",
        help="Disable video receive/display (skip binding the MJPEG UDP port)",
    )
    parser.add_argument("--car-host", required=True, help="Rover control IP or hostname")
    parser.add_argument(
        "--car-port",
        type=int,
        default=8888,
        help="Car control UDP port (default: %(default)s)",
    )
    parser.add_argument("--joystick-index", type=int, default=0, help="Joystick index (default: %(default)s)")
    parser.add_argument(
        "--throttle-axis",
        type=int,
        default=None,
        help="Axis index for throttle (default: config or 1)",
    )
    parser.add_argument(
        "--steer-axis",
        type=int,
        default=None,
        help="Axis index for steering (default: config or 3)",
    )
    parser.add_argument(
        "--throttle-scale",
        type=float,
        default=None,
        help="Multiply raw throttle axis by this value (default: config or -1)",
    )
    parser.add_argument(
        "--steer-scale",
        type=float,
        default=None,
        help="Multiply raw steering axis by this value (default: config or 1)",
    )
    parser.add_argument(
        "--invert-throttle",
        action="store_true",
        help="Invert throttle axis (multiply scale by -1) at startup",
    )
    parser.add_argument(
        "--invert-steer",
        action="store_true",
        help="Invert steering axis (multiply scale by -1) at startup",
    )
    parser.add_argument(
        "--deadzone",
        type=float,
        default=None,
        help="Axis deadzone (default: config or 0.08)",
    )
    parser.add_argument(
        "--gamepad-config",
        default=str(GAMEPAD_CONFIG_PATH),
        help="Path to saved gamepad mapping (default: %(default)s)",
    )
    parser.add_argument(
        "--no-gamepad-config",
        action="store_true",
        help="Ignore saved gamepad mapping and rely on CLI defaults",
    )
    parser.add_argument("--max-speed", type=int, default=200, help="Base DRIVE magnitude (0-255, default: %(default)s)")
    parser.add_argument("--boost-button", type=int, help="Button index for BOOST speed (optional)")
    parser.add_argument(
        "--boost-speed",
        type=int,
        default=255,
        help="Speed to use while BOOST button is held (default: %(default)s)",
    )
    parser.add_argument("--slow-button", type=int, help="Button index for slow mode (optional)")
    parser.add_argument(
        "--slow-factor",
        type=float,
        default=0.4,
        help="Speed multiplier while the slow button is held (default: %(default)s)",
    )
    parser.add_argument("--arm-button", type=int, help="Button to arm with sticks neutral (required with --no-video)")
    parser.add_argument("--stop-button", type=int, help="Button index that forces STOP while held")
    parser.add_argument(
        "--command-rate",
        type=float,
        default=20.0,
        help="Maximum DRIVE send rate in Hz (default: %(default)s)",
    )
    parser.add_argument("--window", default="FPV Controller", help="OpenCV window title (default: %(default)s)")
    parser.add_argument(
        "--rotate",
        type=int,
        choices=(0, 90, 180, 270),
        default=0,
        help="Rotate displayed frames by this many degrees (default: %(default)s)",
    )
    parser.add_argument(
        "--flip",
        choices=("horizontal", "vertical", "both"),
        help="Flip frames horizontally, vertically, or both prior to display",
    )
    parser.add_argument(
        "--record",
        dest="record",
        action="store_true",
        default=True,
        help="Record FPV stream to movie/ via FFmpeg (default: on)",
    )
    parser.add_argument(
        "--no-record",
        dest="record",
        action="store_false",
        help="Disable FPV recording",
    )
    parser.add_argument(
        "--record-dir",
        default=None,
        help="Recording directory (default: tools/movie when --record is set)",
    )
    parser.add_argument(
        "--signal-interface",
        help="Wi-Fi interface name to sample RSSI via iw (optional)",
    )
    parser.add_argument(
        "--signal-interval",
        type=float,
        default=2.0,
        help="Seconds between RSSI polls when --signal-interface is set (default: %(default)s)",
    )
    parser.add_argument(
        "--telemetry-host",
        default=DEFAULT_TELEMETRY_HOST,
        help="Bind host for telemetry (default: %(default)s)",
    )
    parser.add_argument(
        "--telemetry-port",
        type=int,
        default=DEFAULT_TELEMETRY_PORT,
        help="UDP port for telemetry (default: %(default)s)",
    )
    parser.add_argument("--no-telemetry", action="store_true", help="Disable telemetry listener/RSSI overlay")
    parser.add_argument("--no-fps", action="store_true", help="Disable FPS overlay in the window")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if args.no_video and args.arm_button is None:
        print("[ctrl] --no-video requires --arm-button and direct line of sight.")
        return 2
    rover_ip = socket.gethostbyname(args.car_host)

    config_path = Path(args.gamepad_config).expanduser()
    mapping = None
    if args.no_gamepad_config:
        print("[joy] Skipping gamepad mapping file (--no-gamepad-config).")
    else:
        mapping = load_gamepad_mapping(config_path)
        if mapping:
            print(f"[joy] Loaded gamepad mapping from {config_path}")
        else:
            print(f"[joy] No gamepad mapping found at {config_path}")

    axes_cfg = mapping.get("axes", {}) if mapping else {}
    buttons_cfg = mapping.get("buttons", {}) if mapping else {}

    throttle_cfg = axes_cfg.get("throttle", {})
    steering_cfg = axes_cfg.get("steering", {})

    throttle_axis = args.throttle_axis if args.throttle_axis is not None else throttle_cfg.get("axis", 1)
    steer_axis = args.steer_axis if args.steer_axis is not None else steering_cfg.get("axis", 3)

    throttle_scale = args.throttle_scale
    if throttle_scale is None:
        throttle_scale = -1.0 if throttle_cfg.get("invert", False) else 1.0
    steer_scale = args.steer_scale
    if steer_scale is None:
        steer_scale = -1.0 if steering_cfg.get("invert", False) else 1.0

    if args.invert_throttle:
        throttle_scale *= -1
    if args.invert_steer:
        steer_scale *= -1

    base_deadzone = resolve_deadzone(args.deadzone, 0.08) if args.deadzone is not None else 0.08
    throttle_deadzone = resolve_deadzone(throttle_cfg.get("deadzone"), base_deadzone)
    steer_deadzone = resolve_deadzone(steering_cfg.get("deadzone"), base_deadzone)

    stop_button = args.stop_button if args.stop_button is not None else buttons_cfg.get("stop")
    boost_button = args.boost_button if args.boost_button is not None else buttons_cfg.get("boost")

    print(
        f"[joy] axes -> throttle axis {throttle_axis} scale {throttle_scale} dz {throttle_deadzone:.2f}; "
        f"steering axis {steer_axis} scale {steer_scale} dz {steer_deadzone:.2f}"
    )
    if stop_button is not None:
        print(f"[joy] STOP button: {stop_button}")
    if boost_button is not None:
        print(f"[joy] BOOST button: {boost_button}")
    print("キー操作: q/Esc で終了, a で操縦許可（スティック中立）, t でスロットル反転, s でステアリング反転")

    pygame.init()
    joystick = init_joystick(args.joystick_index)

    recorder: Optional[VideoRecorder] = None
    if args.record and not args.no_video:
        record_dir = Path(args.record_dir) if args.record_dir else Path(__file__).resolve().parent / "movie"
        recorder = VideoRecorder(record_dir)
    elif args.record and args.no_video:
        print("[video] Recording disabled because --no-video is set")

    signal_monitor: Optional[SignalMonitor] = None
    if args.signal_interface:
        signal_monitor = SignalMonitor(args.signal_interface, interval=max(0.5, args.signal_interval))
        signal_monitor.start()

    telemetry_state: Optional[TelemetryState] = None
    telemetry_rx: Optional[TelemetryReceiver] = None
    if not args.no_telemetry:
        telemetry_state = TelemetryState()
        telemetry_rx = TelemetryReceiver(args.telemetry_host, args.telemetry_port, telemetry_state)
        telemetry_rx.start()
    else:
        print("[tel] Telemetry listener disabled (--no-telemetry).")

    frame_queue: Optional[queue.Queue[FrameResult]] = None
    receiver: Optional[UdpVideoReceiver] = None
    if not args.no_video:
        frame_queue = queue.Queue(maxsize=2)
        receiver = UdpVideoReceiver(
            args.video_host,
            args.video_port,
            frame_queue,
            args.rotate,
            rover_ip,
            args.flip,
            recorder,
        )
        receiver.start()
    else:
        print("[video] Skipping video receiver (no UDP bind) because --no-video is set")

    ctrl_sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    ctrl_addr = (rover_ip, args.car_port)
    ctrl_sock.connect(ctrl_addr)
    ctrl_sock.setblocking(False)
    print(f"[ctrl] Sending UDP commands to {ctrl_addr[0]}:{ctrl_addr[1]}")

    last_payload: Optional[str] = None
    last_send_ts = 0.0
    send_interval = 1.0 / max(1.0, args.command_rate)

    current_left = 0
    current_right = 0
    current_speed_limit = args.max_speed
    last_frame: Optional[FrameResult] = None
    window_created = False
    if not args.no_video:
        cv2.namedWindow(args.window, cv2.WINDOW_NORMAL)
        window_created = True

    gate = ControlGate()
    last_ping = float("-inf")
    arm_button_held = False
    key = -1

    def on_term(_signum, _frame):
        raise KeyboardInterrupt

    previous_sigterm = signal.signal(signal.SIGTERM, on_term)
    try:
        while True:
            if frame_queue is not None:
                try:
                    last_frame = frame_queue.get_nowait()
                except queue.Empty:
                    pass

            if any(event.instance_id == joystick.get_instance_id()
                   for event in pygame.event.get(pygame.JOYDEVICEREMOVED)):
                break
            pygame.event.clear()
            if not joystick.get_init() or pygame.joystick.get_count() == 0:
                break

            throttle_raw = joystick.get_axis(throttle_axis) * throttle_scale
            steer_raw = joystick.get_axis(steer_axis) * steer_scale
            throttle = apply_deadzone(throttle_raw, throttle_deadzone)
            steer = apply_deadzone(steer_raw, steer_deadzone)

            speed_limit = max(0, min(MAX_PWM, args.max_speed))
            if args.slow_button is not None and joystick.get_button(args.slow_button):
                speed_limit = int(speed_limit * max(0.0, min(1.0, args.slow_factor)))
            if boost_button is not None and joystick.get_button(boost_button):
                speed_limit = max(speed_limit, min(MAX_PWM, args.boost_speed))
            current_speed_limit = speed_limit

            left_norm, right_norm = mix_axes(throttle, steer)
            left = clamp_int(left_norm * speed_limit)
            right = clamp_int(right_norm * speed_limit)

            now = time.monotonic()
            video_ok = args.no_video or (
                last_frame is not None and now < last_frame.received_at + VIDEO_TIMEOUT
            )
            stop_pressed = stop_button is not None and joystick.get_button(stop_button)
            arm_pressed = args.arm_button is not None and joystick.get_button(args.arm_button)
            request_arm = key == ord("a") or (arm_pressed and not arm_button_held)
            arm_button_held = arm_pressed
            neutral = throttle == 0 and steer == 0
            replies = []
            for _ in range(32):
                try:
                    replies.append(ctrl_sock.recv(128).strip())
                except (BlockingIOError, ConnectionRefusedError):
                    break
            command = gate.step(now=now, video_ok=video_ok, stop=stop_pressed,
                                request=request_arm, neutral=neutral, replies=replies)
            if command:
                ctrl_sock.send(command.encode("ascii"))
                last_payload = None

            if gate.armed:
                last_payload, last_send_ts = maybe_send_command(
                    ctrl_sock, ctrl_addr, f"DRIVE {left} {right}",
                    last_payload, last_send_ts, send_interval,
                )
            else:
                left = right = 0
                if not gate.deadline and now - last_ping >= 1.0:
                    ctrl_sock.send(b"PING")
                    last_ping = now
            current_left, current_right = left, right

            if not args.no_video and last_frame is not None:
                frame = last_frame.image.copy()
                if signal_monitor:
                    signal_monitor.update_remote_ip(last_frame.remote[0])
                state = "ARMED" if gate.armed else "PRESS A TO ARM" if video_ok else "VIDEO STALE - STOPPED"
                overlay = f"{state}  L:{current_left:4d}  R:{current_right:4d}  max:{current_speed_limit:3d}"
                if not args.no_fps and last_frame.fps:
                    overlay += f"  FPS:{last_frame.fps:4.1f}"
                cv2.putText(
                    frame,
                    overlay,
                    (12, frame.shape[0] - 16),
                    cv2.FONT_HERSHEY_SIMPLEX,
                    0.5,
                    (40, 255, 40),
                    1,
                    cv2.LINE_AA,
                )
                info_lines = [(f"{last_frame.remote[0]}:{last_frame.remote[1]}", (255, 255, 255))]
                if telemetry_state:
                    snap = telemetry_state.snapshot()
                    if snap.rssi is not None:
                        if snap.rssi > -60:
                            telem_color = (40, 255, 40)
                        elif snap.rssi > -75:
                            telem_color = (255, 200, 40)
                        else:
                            telem_color = (0, 120, 255)
                        telem_text = f"RSSI:{snap.rssi} dBm"
                        if snap.age > 3.0:
                            telem_text += " (stale)"
                            telem_color = (180, 180, 180)
                        info_lines.append((telem_text, telem_color))
                if signal_monitor:
                    sig_text = signal_monitor.get_overlay()
                    if sig_text:
                        info_lines.append((sig_text, (255, 200, 40)))
                for idx, (text, color) in enumerate(info_lines):
                    y = 24 + idx * 22
                    cv2.putText(
                        frame,
                        text,
                        (12, y),
                        cv2.FONT_HERSHEY_SIMPLEX,
                        0.5,
                        color,
                        1,
                        cv2.LINE_AA,
                    )
                if recorder and recorder.active:
                    cv2.putText(
                        frame,
                        "REC",
                        (frame.shape[1] - 70, 30),
                        cv2.FONT_HERSHEY_SIMPLEX,
                        0.8,
                        (0, 0, 255),
                        2,
                        cv2.LINE_AA,
                    )
                cv2.imshow(args.window, frame)

            key = cv2.waitKey(1) & 0xFF if not args.no_video else -1
            if key in (27, ord("q")) or (window_created and cv2.getWindowProperty(args.window, cv2.WND_PROP_VISIBLE) < 1):
                break
            if gate.armed and key in (ord("t"), ord("s")):
                ctrl_sock.send(b"STOP")
                gate.armed = False
            if key == ord("t"):
                throttle_scale *= -1
                print(f"[joy] Throttle inverted -> scale {throttle_scale}")
            if key == ord("s"):
                steer_scale *= -1
                print(f"[joy] Steering inverted -> scale {steer_scale}")

    except KeyboardInterrupt:
        print("\nInterrupted by user.")
    finally:
        signal.signal(signal.SIGTERM, previous_sigterm)
        try:
            ctrl_sock.sendto(b"STOP", ctrl_addr)
        except OSError:
            pass
        if receiver is not None:
            receiver.stop()
            receiver.join(timeout=1.0)
        ctrl_sock.close()
        pygame.quit()
        if window_created:
            cv2.destroyAllWindows()
        if recorder:
            recorder.stop()
        if signal_monitor:
            signal_monitor.stop()
        if telemetry_rx:
            telemetry_rx.stop()
            telemetry_rx.join(timeout=1.0)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
