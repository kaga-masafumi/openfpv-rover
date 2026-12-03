"""
FPV HUD viewer with IMU/PWM overlay.
- Receives MJPEG over UDP (port 5000 by default).
- Receives telemetry over UDP (port 8890 by default):
  IMU R=+2.50 P=-1.20 Y=+33.40
  SPD L=150 R=200
"""

from __future__ import annotations

import argparse
import math
import queue
import re
import socket
import threading
import time
from dataclasses import dataclass
from typing import Optional, Tuple

import cv2
import numpy as np

if __package__:
    from .udp_frames import FrameBuffer
else:
    from udp_frames import FrameBuffer

SOCKET_RECV_SIZE = 1500
DEFAULT_VIDEO_HOST = "0.0.0.0"
DEFAULT_VIDEO_PORT = 5000
DEFAULT_TELEMETRY_HOST = "0.0.0.0"
DEFAULT_TELEMETRY_PORT = 8890


@dataclass
class FrameResult:
  image: np.ndarray
  remote: Tuple[str, int]
  fps: float


@dataclass
class TelemetrySnapshot:
  roll: Optional[float]
  pitch: Optional[float]
  yaw: Optional[float]
  left_pwm: Optional[int]
  right_pwm: Optional[int]
  rssi: Optional[int]
  imu_age: float
  spd_age: float
  rssi_age: float
  now: float


class TelemetryState:
  def __init__(self) -> None:
    self._lock = threading.Lock()
    self._roll: Optional[float] = None
    self._pitch: Optional[float] = None
    self._yaw: Optional[float] = None
    self._left: Optional[int] = None
    self._right: Optional[int] = None
    self._imu_ts: float = 0.0
    self._spd_ts: float = 0.0
    self._rssi: Optional[int] = None
    self._rssi_ts: float = 0.0

  def update_imu(self, roll: float, pitch: float, yaw: float) -> None:
    with self._lock:
      self._roll = roll
      self._pitch = pitch
      self._yaw = yaw
      self._imu_ts = time.time()

  def update_speed(self, left: int, right: int) -> None:
    with self._lock:
      self._left = left
      self._right = right
      self._spd_ts = time.time()

  def update_rssi(self, rssi: int) -> None:
    with self._lock:
      self._rssi = rssi
      self._rssi_ts = time.time()

  def snapshot(self) -> TelemetrySnapshot:
    now = time.time()
    with self._lock:
      imu_age = now - self._imu_ts if self._imu_ts else float("inf")
      spd_age = now - self._spd_ts if self._spd_ts else float("inf")
      rssi_age = now - self._rssi_ts if self._rssi_ts else float("inf")
      return TelemetrySnapshot(
        roll=self._roll,
        pitch=self._pitch,
        yaw=self._yaw,
        left_pwm=self._left,
        right_pwm=self._right,
        rssi=self._rssi,
        imu_age=imu_age,
        spd_age=spd_age,
        rssi_age=rssi_age,
        now=now,
      )


def parse_imu_line(line: str) -> Optional[Tuple[float, float, float]]:
  m = re.search(r"IMU\s+R=([+-]?\d+(?:\.\d+)?)\s+P=([+-]?\d+(?:\.\d+)?)\s+Y=([+-]?\d+(?:\.\d+)?)", line, re.IGNORECASE)
  if not m:
    return None
  r, p, y = m.groups()
  return float(r), float(p), float(y)


def parse_spd_line(line: str) -> Optional[Tuple[int, int]]:
  m = re.search(r"SPD\s+L=([+-]?\d+)\s+R=([+-]?\d+)", line, re.IGNORECASE)
  if not m:
    return None
  l, r = m.groups()
  return int(l), int(r)


def parse_rssi_line(line: str) -> Optional[int]:
  m = re.search(r"RSSI\s+([+-]?\d+)", line, re.IGNORECASE)
  if not m:
    return None
  return int(m.group(1))


class TelemetryReceiver(threading.Thread):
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
    sock.bind(self._addr)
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
        imu = parse_imu_line(line)
        if imu:
          self._state.update_imu(*imu)
          continue
        spd = parse_spd_line(line)
        if spd:
          self._state.update_speed(*spd)
          continue
        rssi = parse_rssi_line(line)
        if rssi is not None:
          self._state.update_rssi(rssi)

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
    frame_queue: queue.Queue[FrameResult],
    rotate: int,
    flip: Optional[str],
    show_fps: bool,
  ) -> None:
    super().__init__(daemon=True)
    self._addr = (host, port)
    self._queue = frame_queue
    self._rotate = rotate
    self._flip = flip
    self._show_fps = show_fps
    self._stop_event = threading.Event()
    self._fb = FrameBuffer()
    self._sock: Optional[socket.socket] = None
    self._fps = 0.0

  def stop(self) -> None:
    self._stop_event.set()
    if self._sock is not None:
      try:
        self._sock.close()
      except OSError:
        pass

  def run(self) -> None:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind(self._addr)
    self._sock = sock
    print(f"[video] Listening on UDP {self._addr[0]}:{self._addr[1]}")

    frame_count = 0
    last_fps_time = time.time()

    while not self._stop_event.is_set():
      try:
        data, remote = sock.recvfrom(SOCKET_RECV_SIZE)
      except OSError:
        break
      assembled = self._fb.add_datagram(data, remote)
      if assembled is None:
        continue
      _frame_id, jpeg = assembled

      img_array = np.frombuffer(jpeg, dtype=np.uint8)
      try:
        img = cv2.imdecode(img_array, cv2.IMREAD_COLOR)
      except cv2.error:
        continue
      if img is None:
        continue

      if self._rotate:
        rotate_flags = {90: cv2.ROTATE_90_CLOCKWISE, 180: cv2.ROTATE_180, 270: cv2.ROTATE_90_COUNTERCLOCKWISE}
        img = cv2.rotate(img, rotate_flags[self._rotate])

      if self._flip and self._flip != "none":
        flip_code = {"horizontal": 1, "vertical": 0, "both": -1}.get(self._flip)
        if flip_code is not None:
          img = cv2.flip(img, flip_code)

      frame_count += 1
      fps = self._fps
      if self._show_fps:
        now = time.time()
        if now - last_fps_time >= 1.0:
          fps = frame_count / (now - last_fps_time)
          self._fps = fps
          frame_count = 0
          last_fps_time = now

      result = FrameResult(image=img, remote=(remote[0], remote[1]), fps=fps)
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

    try:
      sock.close()
    except OSError:
      pass


def rotate_point(x: float, y: float, cx: float, cy: float, rad: float) -> Tuple[int, int]:
  dx = x - cx
  dy = y - cy
  rx = dx * math.cos(rad) - dy * math.sin(rad)
  ry = dx * math.sin(rad) + dy * math.cos(rad)
  return int(cx + rx), int(cy + ry)


def draw_hud(frame: np.ndarray, telem: TelemetrySnapshot) -> None:
  h, w = frame.shape[:2]
  cx, cy = w // 2, h // 2

  accent = (0, 255, 180)
  warn = (0, 200, 255)
  muted = (140, 140, 140)
  text_color = (235, 235, 235)

  imu_stale = telem.imu_age > 1.0
  spd_stale = telem.spd_age > 1.0
  horizon_color = muted if imu_stale else accent

  overlay = frame.copy()

  # Subtle artificial horizon only
  if telem.roll is not None and telem.pitch is not None:
    roll_rad = math.radians(telem.roll)
    y_offset = telem.pitch * 3.5
    p1 = (cx - w, cy + y_offset)
    p2 = (cx + w, cy + y_offset)
    rp1 = rotate_point(*p1, cx, cy, roll_rad)
    rp2 = rotate_point(*p2, cx, cy, roll_rad)
    cv2.line(overlay, rp1, rp2, horizon_color, 2, cv2.LINE_AA)

    tick_len = 48
    t1 = rotate_point(cx - tick_len, cy, cx, cy, roll_rad)
    t2 = rotate_point(cx + tick_len, cy, cx, cy, roll_rad)
    cv2.line(overlay, t1, t2, horizon_color, 2, cv2.LINE_AA)

  cv2.addWeighted(overlay, 0.45, frame, 0.55, 0, frame)

  # Minimal reticle
  cv2.circle(frame, (cx, cy), 10, horizon_color, 1, cv2.LINE_AA)
  cv2.line(frame, (cx - 14, cy), (cx - 4, cy), horizon_color, 1, cv2.LINE_AA)
  cv2.line(frame, (cx + 4, cy), (cx + 14, cy), horizon_color, 1, cv2.LINE_AA)
  cv2.line(frame, (cx, cy - 14), (cx, cy - 4), horizon_color, 1, cv2.LINE_AA)
  cv2.line(frame, (cx, cy + 4), (cx, cy + 14), horizon_color, 1, cv2.LINE_AA)

  heading = telem.yaw % 360.0 if telem.yaw is not None else None
  heading_text = f"HDG {heading:06.2f}" if heading is not None else "HDG ---.--"
  heading_color = warn if imu_stale else accent
  cv2.putText(frame, heading_text, (14, 28), cv2.FONT_HERSHEY_SIMPLEX, 0.65, heading_color, 2, cv2.LINE_AA)

  pitch_text = f"P {telem.pitch:+05.1f}" if telem.pitch is not None else "P --.-"
  roll_text = f"R {telem.roll:+05.1f}" if telem.roll is not None else "R --.-"
  cv2.putText(frame, pitch_text, (14, 52), cv2.FONT_HERSHEY_SIMPLEX, 0.55, text_color, 2, cv2.LINE_AA)
  cv2.putText(frame, roll_text, (14, 74), cv2.FONT_HERSHEY_SIMPLEX, 0.55, text_color, 2, cv2.LINE_AA)

  rssi_text = "RSSI ---"
  rssi_color = muted
  if telem.rssi is not None:
    rssi_text = f"RSSI {telem.rssi} dBm"
    if telem.rssi > -60:
      rssi_color = accent
    elif telem.rssi > -75:
      rssi_color = warn
    else:
      rssi_color = (0, 120, 255)
  if telem.rssi_age > 3.0:
    rssi_color = muted
    rssi_text += " (stale)"
  text_size, _ = cv2.getTextSize(rssi_text, cv2.FONT_HERSHEY_SIMPLEX, 0.55, 2)
  rssi_pos = (w - text_size[0] - 14, 28)
  cv2.putText(frame, rssi_text, rssi_pos, cv2.FONT_HERSHEY_SIMPLEX, 0.55, rssi_color, 2, cv2.LINE_AA)

  bar_height = int(h * 0.22)
  bar_width = 14
  pad = 16
  bars = [("L", telem.left_pwm, pad), ("R", telem.right_pwm, w - pad - bar_width)]
  for label, val, x in bars:
    color = muted if spd_stale or val is None else accent
    center_line = (x, cy, x + bar_width, cy)
    cv2.line(frame, (center_line[0], center_line[1]), (center_line[2], center_line[3]), (90, 90, 90), 1, cv2.LINE_AA)
    cv2.rectangle(frame, (x, cy - bar_height), (x + bar_width, cy + bar_height), (80, 80, 80), 1)
    if val is not None:
      mag = min(abs(val) / 255.0, 1.0)
      height = int(bar_height * mag)
      top = cy - height if val >= 0 else cy
      bottom = cy if val >= 0 else cy + height
      cv2.rectangle(frame, (x + 2, top), (x + bar_width - 2, bottom), color, cv2.FILLED)
    cv2.putText(frame, label, (x - 2, cy - bar_height - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.5, text_color, 1, cv2.LINE_AA)
    value_text = f"{val:+d}" if val is not None else "--"
    cv2.putText(frame, value_text, (x - 2, cy + bar_height + 18), cv2.FONT_HERSHEY_SIMPLEX, 0.45, color, 1, cv2.LINE_AA)

  if spd_stale:
    cv2.putText(frame, "SPEED STALE", (cx - 70, h - 18), cv2.FONT_HERSHEY_SIMPLEX, 0.55, warn, 2, cv2.LINE_AA)


def window_available(name: str) -> bool:
  """Check whether an OpenCV window exists/visible before calling window APIs."""
  try:
    visible = cv2.getWindowProperty(name, cv2.WND_PROP_VISIBLE)
  except cv2.error:
    return False
  return visible >= 0


def parse_args() -> argparse.Namespace:
  p = argparse.ArgumentParser(description=__doc__)
  p.add_argument("--video-host", default=DEFAULT_VIDEO_HOST, help="Bind host for video (default: %(default)s)")
  p.add_argument("--video-port", type=int, default=DEFAULT_VIDEO_PORT, help="UDP port for video (default: %(default)s)")
  p.add_argument("--telemetry-host", default=DEFAULT_TELEMETRY_HOST, help="Bind host for telemetry (default: %(default)s)")
  p.add_argument("--telemetry-port", type=int, default=DEFAULT_TELEMETRY_PORT, help="UDP port for telemetry (default: %(default)s)")
  p.add_argument("--car-host", help="Optional: car control host to send a one-shot PING for telemetry kick")
  p.add_argument("--car-port", type=int, default=8888, help="Car control UDP port (default: %(default)s)")
  p.add_argument("--window", default="FPV HUD", help="OpenCV window title")
  p.add_argument("--no-fps", action="store_true", help="Disable FPS calculation/title update")
  p.add_argument("--no-hud", action="store_true", help="Disable HUD overlay (show raw video)")
  p.add_argument(
    "--rotate",
    type=int,
    choices=(0, 90, 180, 270),
    default=0,
    help="Rotate displayed frames by degrees (default: %(default)s)",
  )
  p.add_argument(
    "--flip",
    choices=("none", "horizontal", "vertical", "both"),
    default="horizontal",
    help="Flip frames before display (default: %(default)s). Use 'none' to disable.",
  )
  return p.parse_args()


def send_initial_ping(host: Optional[str], port: int) -> None:
  if not host:
    return
  try:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(0.5)
    sock.sendto(b"PING", (host, port))
    sock.close()
    print(f"[hud] Sent initial PING to {host}:{port} to kick telemetry")
  except OSError as exc:
    print(f"[hud] Failed to send initial PING to {host}:{port}: {exc}")


def main() -> int:
  args = parse_args()

  frame_queue: queue.Queue[FrameResult] = queue.Queue(maxsize=2)
  telemetry_state = TelemetryState()

  video_rx = UdpVideoReceiver(
    args.video_host,
    args.video_port,
    frame_queue,
    rotate=args.rotate,
    flip=args.flip,
    show_fps=not args.no_fps,
  )
  tel_rx = TelemetryReceiver(args.telemetry_host, args.telemetry_port, telemetry_state)

  video_rx.start()
  tel_rx.start()

  send_initial_ping(args.car_host, args.car_port)

  cv2.namedWindow(args.window, cv2.WINDOW_NORMAL)
  last_frame: Optional[FrameResult] = None

  try:
    while True:
      try:
        last_frame = frame_queue.get(timeout=0.1)
      except queue.Empty:
        pass

      if last_frame is None:
        continue

      frame = last_frame.image.copy()

      if not args.no_hud:
        snapshot = telemetry_state.snapshot()
        draw_hud(frame, snapshot)

      if not args.no_fps and last_frame.fps and window_available(args.window):
        try:
          cv2.setWindowTitle(args.window, f"{args.window} - {last_frame.fps:.1f} FPS from {last_frame.remote[0]}")
        except cv2.error:
          pass

      try:
        cv2.imshow(args.window, frame)
      except cv2.error as e:
        print(f"[hud] OpenCV window error: {e}")
        break
      key = cv2.waitKey(1) & 0xFF
      if key in (27, ord("q")):
        break
  except KeyboardInterrupt:
    print("\nInterrupted.")
  finally:
    video_rx.stop()
    tel_rx.stop()
    video_rx.join(timeout=1.0)
    tel_rx.join(timeout=1.0)
    cv2.destroyAllWindows()
  return 0


if __name__ == "__main__":
  raise SystemExit(main())
