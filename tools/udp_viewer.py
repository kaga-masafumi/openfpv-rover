#!/usr/bin/env python3
"""Simple UDP MJPEG viewer for the ESP32 UDP streaming spec.

Listens on a UDP port (default 5000), reassembles MJPEG frames from
chunked packets with a 16-byte header, and displays them using OpenCV.

Header (little-endian, 16 bytes):
  0:2   frame_id (uint16)
  2:4   packet_id (uint16)
  4:6   total_packets (uint16)
  6:8   data_len (uint16)
  8:12  reserved (uint32)
  12:16 crc32 (uint32, optional/unused)

Requirements:
  pip install opencv-python numpy
"""

from __future__ import annotations

import argparse
import socket
import sys
import time

if __package__:
    from .udp_frames import FrameBuffer
else:
    from udp_frames import FrameBuffer

import cv2
import numpy as np


DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 5000
SOCKET_RECV_SIZE = 2048  # header(16) + payload(~1400)


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--host", default=DEFAULT_HOST, help="Bind host (default: %(default)s)")
    p.add_argument("--port", type=int, default=DEFAULT_PORT, help="UDP port to bind (default: %(default)s)")
    p.add_argument("--max-frames", type=int, default=32, help="Max in-flight frames to buffer")
    p.add_argument("--gc-sec", type=float, default=2.0, help="Garbage collect incomplete frames older than this (s)")
    p.add_argument("--window", default="FPV Stream", help="OpenCV window title")
    p.add_argument("--no-fps", action="store_true", help="Disable FPS overlay")
    p.add_argument(
        "--rotate",
        type=int,
        choices=(0, 90, 180, 270),
        default=0,
        help="Rotate displayed frames by this many degrees (default: %(default)s)",
    )
    p.add_argument(
        "--flip",
        choices=("horizontal", "vertical", "both"),
        help="Flip frames horizontally, vertically, or both prior to display",
    )
    return p.parse_args()


def main() -> int:
    args = parse_args()
    addr = (args.host, args.port)
    fb = FrameBuffer(max_frames=args.max_frames, gc_seconds=args.gc_sec)

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        sock.bind(addr)
    except OSError as e:
        print(f"Failed to bind {addr}: {e}", file=sys.stderr)
        return 2

    print(f"Listening on UDP {addr[0]}:{addr[1]} ...")

    last_ts = time.time()
    frames = 0

    while True:
        try:
            data, remote = sock.recvfrom(SOCKET_RECV_SIZE)
        except KeyboardInterrupt:
            print("\nInterrupted.")
            break

        assembled = fb.add_datagram(data, remote)
        if assembled is None:
            continue
        _frame_id, jpeg = assembled

        # Decode JPEG to BGR image
        img_array = np.frombuffer(jpeg, dtype=np.uint8)
        try:
            img = cv2.imdecode(img_array, cv2.IMREAD_COLOR)
        except cv2.error:
            continue
        if img is None:
            # decoding failed; skip
            continue

        frames += 1
        now = time.time()
        if not args.no_fps and now - last_ts >= 1.0:
            fps = frames / (now - last_ts)
            last_ts = now
            frames = 0
            # Overlay FPS in the window title
            cv2.setWindowTitle(args.window, f"{args.window} - {fps:.1f} FPS from {remote[0]}")

        if args.rotate:
            rotate_flags = {
                90: cv2.ROTATE_90_CLOCKWISE,
                180: cv2.ROTATE_180,
                270: cv2.ROTATE_90_COUNTERCLOCKWISE,
            }
            img = cv2.rotate(img, rotate_flags[args.rotate])

        if args.flip:
            flip_code = {
                "horizontal": 1,
                "vertical": 0,
                "both": -1,
            }[args.flip]
            img = cv2.flip(img, flip_code)

        cv2.imshow(args.window, img)
        key = cv2.waitKey(1) & 0xFF
        if key in (27, ord('q')):  # ESC or q
            break

    cv2.destroyAllWindows()
    sock.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
