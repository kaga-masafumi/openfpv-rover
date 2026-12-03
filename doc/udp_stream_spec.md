# OpenFPV Rover UDP video protocol

The rover sends a JPEG image as UDP datagrams to port 5000. The sender uses
one destination per frame, configured by `UDP_TARGET_IP` or registered by
`PING` on UDP 8888.

| Offset | Bytes | Field |
| --- | ---: | --- |
| 0 | 2 | Frame ID, wraps from 65535 to 0 |
| 2 | 2 | Zero-based packet index |
| 4 | 2 | Number of packets in the frame, 1–512 |
| 6 | 2 | Payload size, 1–1400 bytes |
| 8 | 4 | Reserved, zero |
| 12 | 4 | Reserved CRC slot, zero |
| 16 | variable | JPEG bytes |

All fields are unsigned and little-endian. Each datagram must contain exactly
one header and its declared payload. All chunks except the last carry 1400
bytes. The final chunk may also be full. There is no retransmission or CRC
verification at this protocol layer.

The receiver assembles only packets from the same source address and port,
deduplicates packet indices, and publishes a complete frame with JPEG start
and end markers. It drops older frames after publishing a newer one, compares
the 16-bit IDs modulo 65536, and caps both in-flight frame slots and their
lifetime. After an idle interval it accepts a new frame sequence so a restarted
rover can be discovered again. The gamepad client also filters video by the
configured rover IP before applying the decoded-frame freshness check.

UDP 8890 carries textual `VID`, `SPD`, `RSSI` and optional `IMU` telemetry.
In VID messages, `ts` is the rover's camera acquisition timestamp (its own
millisecond clock), `len` is JPEG size, `enc` and `send` are elapsed device
times, `lag` / `q` are scheduling hints, and `ok` reflects local send status.
The relative delay logger matches frames and VID metadata by frame ID and
subtracts the initial clock offset. It does not measure when a display emits
the image. Use one rover stream per capture and report conditions alongside
any measured numbers.
