"""Encode a bounded, real-time WebM from the station's latest JPEG and optional rover PCM."""
import os
import select
import shutil
import socket
import struct
import sys
import time

import gi
gi.require_version("Gst", "1.0")
from gi.repository import Gst

Gst.init(None)
os.nice(5)
path, flip, mic = sys.argv[1:]
minimum_free = 2 * 1024**3
if shutil.disk_usage(os.path.dirname(path)).free < minimum_free:
    sys.exit(3)
pipeline = Gst.parse_launch(
    "webmmux name=mux ! filesink name=file "
    "appsrc name=video is-live=true format=time block=true max-bytes=1048576 "
    "caps=image/jpeg,framerate=20/1 ! jpegdec ! videoconvert ! video/x-raw,format=I420 "
    f"! videoflip method={int(flip)} ! vp8enc deadline=1 threads=2 cpu-used=8 "
    "target-bitrate=2000000 keyframe-max-dist=40 ! queue ! mux. "
    + ("appsrc name=audio is-live=true format=time block=true max-bytes=32000 "
       "caps=audio/x-raw,format=S16LE,channels=1,rate=16000,layout=interleaved "
       "! opusenc bitrate=32000 ! queue ! mux." if mic == "1" else ""))
pipeline.get_by_name("file").set_property("location", path)
video = pipeline.get_by_name("video")
audio = pipeline.get_by_name("audio")
bus = pipeline.get_bus()
flags = Gst.MessageType.ERROR | Gst.MessageType.EOS

def push(src, data, pts, duration):
    buf = Gst.Buffer.new_allocate(None, len(data), None)
    buf.fill(0, data)
    buf.pts = pts
    buf.duration = duration
    if src.emit("push-buffer", buf) != Gst.FlowReturn.OK:
        raise RuntimeError("encoder rejected media")

def check(message):
    if message and message.type == Gst.MessageType.ERROR:
        raise RuntimeError(message.parse_error()[0].message)

sock = None
if audio is not None:
    rover = os.environ["OPENFPV_ROVER_IP"]
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.bind((os.environ["OPENFPV_LISTEN"].split(":")[0], 5001))
    sock.setblocking(False)

def record():
    os.set_blocking(0, False)
    pending = bytearray()
    latest = None
    started = time.monotonic_ns()
    next_video = next_audio = renew = check_disk = 0
    last_seq = None
    last_sound = 0
    sound = False
    exit_code = 0
    while True:
        check(bus.pop_filtered(flags))
        now = time.monotonic_ns() - started
        if now >= check_disk:
            if shutil.disk_usage(os.path.dirname(path)).free < minimum_free:
                exit_code = 3
                break
            check_disk = now + Gst.SECOND
        if sock and now >= renew:
            sock.sendto(b"MIC", (rover, 8888))
            renew = now + Gst.SECOND // 2
        if latest is not None and now >= next_video:
            pts = now // 50000000 * 50000000
            push(video, latest, pts, 50000000)
            next_video = pts + 50000000
        if sock and now >= next_audio:
            pcm = None
            for _ in range(12):
                try:
                    packet, sender = sock.recvfrom(649)
                except BlockingIOError:
                    break
                if sender[0] != rover or len(packet) != 648 or packet[:4] != b"PCM1":
                    continue
                seq = struct.unpack_from("<I", packet, 4)[0]
                if last_seq is not None and (seq - last_seq) % 2**32 not in range(1, 2**31) and now-last_sound < Gst.SECOND:
                    continue
                last_seq, last_sound, pcm = seq, now, packet[8:]
                if next_audio + 60000000 >= now:
                    break
            live = last_seq is not None and now-last_sound < Gst.SECOND
            if live != sound:
                print("audio" if live else "silent", flush=True)
                sound = live
            next_audio = max(next_audio, now // 20000000 * 20000000)
            push(audio, pcm or bytes(640), next_audio, 20000000)
            next_audio += 20000000
        if select.select([0], [], [], 0.005)[0]:
            data = os.read(0, 131072)
            if not data:
                break
            pending.extend(data)
            while len(pending) >= 4:
                size = struct.unpack_from("<I", pending)[0]
                if not 0 < size <= 512 * 1400:
                    raise ValueError("invalid image length")
                if len(pending) < 4 + size:
                    break
                latest = bytes(pending[4:4+size])
                del pending[:4+size]
    if not next_video and latest:
        push(video, latest, 0, 50000000)
    if not latest:
        raise RuntimeError("no video frames")
    for src in (video, audio):
        if src is not None:
            src.emit("end-of-stream")
    msg = bus.timed_pop_filtered(6 * Gst.SECOND, flags)
    if not msg:
        raise RuntimeError("encoder finalization timed out")
    check(msg)
    return exit_code

try:
    pipeline.set_state(Gst.State.PLAYING)
    code = record()
finally:
    if sock:
        sock.sendto(b"MIC_OFF", (rover, 8888))
        sock.close()
    pipeline.set_state(Gst.State.NULL)
sys.exit(code)
