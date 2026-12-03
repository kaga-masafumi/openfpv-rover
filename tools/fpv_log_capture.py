#!/usr/bin/env python3
"""Capture FPV video/telemetry logs into CSV for latency analysis."""

from __future__ import annotations

import argparse
import csv
import re
import socket
import threading
import time
from dataclasses import dataclass
from typing import Dict, Optional, Tuple

if __package__:
    from .udp_frames import FrameBuffer
else:
    from udp_frames import FrameBuffer


DEFAULT_VIDEO_HOST = "0.0.0.0"
DEFAULT_VIDEO_PORT = 5000
DEFAULT_TELEMETRY_HOST = "0.0.0.0"
DEFAULT_TELEMETRY_PORT = 8890
SOCKET_RECV_SIZE = 2048  # header(16) + payload


@dataclass
class VideoMeta:
    frame_id: int
    capture_ts_ms: int
    jpeg_size: int
    send_time_ms: int
    encode_time_ms: int
    lag_frames: int
    send_ok: int
    recv_monotonic: float


@dataclass
class PendingFrame:
    frame_id: int
    rx_monotonic_ms: float
    rx_ts_ms: float
    jpeg_size: int
    created: float


class TelemetryState:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._rssi: Optional[int] = None
        self._rssi_ts: float = 0.0
        self._imu: Tuple[Optional[float], Optional[float], Optional[float]] = (None, None, None)
        self._imu_ts: float = 0.0

    def update_rssi(self, rssi: int) -> None:
        with self._lock:
            self._rssi = rssi
            self._rssi_ts = time.time()

    def update_imu(self, roll: float, pitch: float, yaw: float) -> None:
        with self._lock:
            self._imu = (roll, pitch, yaw)
            self._imu_ts = time.time()

    def snapshot(self) -> Tuple[Optional[int], Optional[float], Optional[float], Optional[float]]:
        with self._lock:
            rssi = self._rssi
            roll, pitch, yaw = self._imu
        return rssi, roll, pitch, yaw


class TelemetryReceiver(threading.Thread):
    def __init__(self,
                 host: str,
                 port: int,
                 state: TelemetryState,
                 meta_store: Dict[int, VideoMeta],
                 lock: threading.Lock,
                 max_meta_age_ms: int) -> None:
        super().__init__(daemon=True)
        self._addr = (host, port)
        self._state = state
        self._meta_store = meta_store
        self._lock = lock
        self._max_meta_age_ms = max_meta_age_ms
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
        print(f"[tel] Listening on UDP {self._addr[0]}:{self._addr[1]}")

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
                vid = parse_vid_line(line)
                if vid:
                    self._handle_vid(vid)
                    continue
                imu = parse_imu_line(line)
                if imu:
                    self._state.update_imu(*imu)
                    continue
                rssi = parse_rssi_line(line)
                if rssi is not None:
                    self._state.update_rssi(rssi)

        try:
            sock.close()
        except OSError:
            pass

    def _handle_vid(self, meta: VideoMeta) -> None:
        now = time.monotonic()
        with self._lock:
            self._meta_store[meta.frame_id] = meta
            self._gc_meta_locked(now)

    def _gc_meta_locked(self, now: float) -> None:
        if not self._meta_store:
            return
        cutoff = now - (self._max_meta_age_ms / 1000.0)
        stale = [fid for fid, meta in self._meta_store.items() if meta.recv_monotonic < cutoff]
        for fid in stale:
            self._meta_store.pop(fid, None)


def parse_vid_line(line: str) -> Optional[VideoMeta]:
    if not line.startswith("VID"):
        return None
    parts = line.split()
    fields: Dict[str, str] = {}
    for token in parts[1:]:
        if "=" not in token:
            continue
        k, v = token.split("=", 1)
        fields[k] = v
    try:
        frame_id = int(fields.get("id", ""))
        capture_ts_ms = int(fields.get("ts", ""))
        jpeg_size = int(fields.get("len", ""))
        encode_time_ms = int(fields.get("enc", "0") or 0)
        send_time_ms = int(fields.get("send", "0") or 0)
        # `lag` is the preferred key. Keep `q` as a backward-compatible fallback.
        lag_frames = int(fields.get("lag", fields.get("q", "0")) or 0)
        send_ok = int(fields.get("ok", "1") or 1)
    except ValueError:
        return None
    return VideoMeta(
        frame_id=frame_id,
        capture_ts_ms=capture_ts_ms,
        jpeg_size=jpeg_size,
        send_time_ms=send_time_ms,
        encode_time_ms=encode_time_ms,
        lag_frames=lag_frames,
        send_ok=send_ok,
        recv_monotonic=time.monotonic(),
    )


def parse_imu_line(line: str) -> Optional[Tuple[float, float, float]]:
    m = re.search(r"IMU\s+R=([+-]?\d+(?:\.\d+)?)\s+P=([+-]?\d+(?:\.\d+)?)\s+Y=([+-]?\d+(?:\.\d+)?)", line, re.IGNORECASE)
    if not m:
        return None
    r, p, y = m.groups()
    return float(r), float(p), float(y)


def parse_rssi_line(line: str) -> Optional[int]:
    m = re.search(r"RSSI\s+([+-]?\d+)", line, re.IGNORECASE)
    if not m:
        return None
    return int(m.group(1))


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--video-host", default=DEFAULT_VIDEO_HOST, help="Bind host for video (default: %(default)s)")
    p.add_argument("--video-port", type=int, default=DEFAULT_VIDEO_PORT, help="UDP port for video (default: %(default)s)")
    p.add_argument("--telemetry-host", default=DEFAULT_TELEMETRY_HOST, help="Bind host for telemetry (default: %(default)s)")
    p.add_argument("--telemetry-port", type=int, default=DEFAULT_TELEMETRY_PORT, help="UDP port for telemetry (default: %(default)s)")
    p.add_argument("--out", default="fpv_log.csv", help="CSV output path (default: %(default)s)")
    p.add_argument("--max-frames", type=int, default=32, help="Max in-flight frames to buffer")
    p.add_argument("--gc-sec", type=float, default=2.0, help="GC incomplete frames older than this (s)")
    p.add_argument("--pending-ms", type=int, default=200, help="Wait for VID metadata this long (ms)")
    p.add_argument("--meta-max-age-ms", type=int, default=1000, help="Drop VID metadata older than this (ms)")
    return p.parse_args()


def main() -> int:
    args = parse_args()

    fb = FrameBuffer(max_frames=args.max_frames, gc_seconds=args.gc_sec)
    meta_store: Dict[int, VideoMeta] = {}
    pending_frames: Dict[int, PendingFrame] = {}
    lock = threading.Lock()
    telemetry_state = TelemetryState()

    tel_rx = TelemetryReceiver(
        args.telemetry_host,
        args.telemetry_port,
        telemetry_state,
        meta_store,
        lock,
        args.meta_max_age_ms,
    )
    tel_rx.start()

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind((args.video_host, args.video_port))
    print(f"[vid] Listening on UDP {args.video_host}:{args.video_port}")

    offset_ms: Optional[float] = None
    last_gc = time.monotonic()

    with open(args.out, "w", newline="") as f:
        writer = csv.writer(f)
        writer.writerow([
            "frame_id",
            "capture_ts_ms",
            "jpeg_size_bytes",
            "lag_frames",
            "queue_len",
            "send_time_ms",
            "encode_time_ms",
            "send_ok",
            "rssi",
            "imu_roll",
            "imu_pitch",
            "imu_yaw",
            "rx_ts_ms",
            "delay_ms",
        ])

        def emit_row(meta: VideoMeta, rx_monotonic_ms: float, rx_ts_ms: float, fallback_size: int) -> None:
            nonlocal offset_ms
            offset_ms = offset_ms if offset_ms is not None else (rx_monotonic_ms - meta.capture_ts_ms)
            delay_ms = rx_monotonic_ms - meta.capture_ts_ms - offset_ms
            if delay_ms < 0:
                delay_ms = 0.0
            rssi, roll, pitch, yaw = telemetry_state.snapshot()
            size = meta.jpeg_size if meta.jpeg_size else fallback_size
            writer.writerow([
                meta.frame_id,
                meta.capture_ts_ms,
                size,
                meta.lag_frames,
                meta.lag_frames,
                meta.send_time_ms,
                meta.encode_time_ms,
                meta.send_ok,
                rssi,
                roll,
                pitch,
                yaw,
                f"{rx_ts_ms:.3f}",
                f"{delay_ms:.3f}",
            ])
            f.flush()

        def flush_matches() -> None:
            matches = []
            with lock:
                for fid in list(pending_frames.keys()):
                    meta = meta_store.pop(fid, None)
                    if meta is None:
                        continue
                    pf = pending_frames.pop(fid)
                    matches.append((meta, pf))
            for meta, pf in matches:
                emit_row(meta, pf.rx_monotonic_ms, pf.rx_ts_ms, pf.jpeg_size)

        while True:
            try:
                data, _remote = sock.recvfrom(SOCKET_RECV_SIZE)
            except KeyboardInterrupt:
                break

            assembled = fb.add_datagram(data, _remote)
            if assembled is None:
                continue
            frame_id, jpeg = assembled

            rx_monotonic_ms = time.monotonic() * 1000.0
            rx_ts_ms = time.time() * 1000.0
            jpeg_size = len(jpeg)

            meta: Optional[VideoMeta] = None
            with lock:
                meta = meta_store.pop(frame_id, None)
                if meta is None:
                    pending_frames[frame_id] = PendingFrame(
                        frame_id=frame_id,
                        rx_monotonic_ms=rx_monotonic_ms,
                        rx_ts_ms=rx_ts_ms,
                        jpeg_size=jpeg_size,
                        created=time.monotonic(),
                    )
            if meta is not None:
                emit_row(meta, rx_monotonic_ms, rx_ts_ms, jpeg_size)
            flush_matches()

            now = time.monotonic()
            if now - last_gc >= 0.1:
                matched = []
                stale = []
                with lock:
                    for fid in list(pending_frames.keys()):
                        meta = meta_store.pop(fid, None)
                        if meta is None:
                            continue
                        pf = pending_frames.pop(fid)
                        matched.append((meta, pf))
                    pending_cutoff = now - (args.pending_ms / 1000.0)
                    stale_frames = [fid for fid, pf in pending_frames.items() if pf.created < pending_cutoff]
                    for fid in stale_frames:
                        stale.append(pending_frames.pop(fid))
                for meta, pf in matched:
                    emit_row(meta, pf.rx_monotonic_ms, pf.rx_ts_ms, pf.jpeg_size)
                for pf in stale:
                    rssi, roll, pitch, yaw = telemetry_state.snapshot()
                    writer.writerow([
                        pf.frame_id,
                        "",
                        pf.jpeg_size,
                        "",
                        "",
                        "",
                        "",
                        rssi,
                        roll,
                        pitch,
                        yaw,
                        f"{pf.rx_ts_ms:.3f}",
                        "",
                    ])
                    f.flush()
                last_gc = now

    tel_rx.stop()
    tel_rx.join(timeout=1.0)
    sock.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
