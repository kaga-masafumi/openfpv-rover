# OpenFPV Rover UDP control and video protocol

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

## UDP control on port 8888

Control messages are ASCII. The configured operator IPv4 is required for
ARM, motion, STOP and configuration commands. PING returns PONG and continues
to support dynamic video registration. An authorized STOP (or S) always
clears the pending challenge and active session and zeros the motor outputs.

| Message | Reply and state |
| --- | --- |
| `ARM? <request>` | `CHALLENGE <request> <token>`. The rover issues one random 128-bit token for the pending request. Only one request can be pending. A repeat of the same request returns the same challenge within its original 400 ms lifetime. An active session or a different pending request returns an error. |
| `ARM <request> <token>` | `OK ARM <request> <token>` for the matching, unexpired challenge. This consumes the challenge and starts a session whose ID is the token. The client requires both values to match its pending exchange. |
| `DRIVE <session> <sequence> <left> <right>` | `OK DRIVE <session> <sequence>` for the current session and a strictly greater sequence number. A rejection is `ERR SESSION <session> <sequence>` or `ERR ORDER <session> <sequence>`. |
| `STOP` | `OK STOP`. Session and sequence fields are unnecessary. A repeat still stops the rover. |

Request IDs and tokens are written as 32 hex digits. Replies emit uppercase
hex. PWM values are integers in -255..255. A sequence is a decimal integer
in 1..4294967295. Sequence gaps are allowed. At the upper limit, the client stops
before sending additional motion. A new ARM is required to reset the sequence.
The watchdog expires 500 ms after ARM confirmation or the last accepted
motion command. Rejected commands and diagnostics do not renew it.
The active session is cleared on a watchdog expiry, detected Wi-Fi disconnect,
STOP or reboot. Pending challenges also expire or are cleared on STOP,
disconnect and reboot. The rover uses fresh randomness for subsequent
challenges. Older bare ARM and motion formats are rejected.

An authorized source can still request STOP. Session and request IDs deal with
stale control traffic; they provide no cryptographic endpoint authentication.

## Display freshness

The gamepad client and standalone HUD keep one pending decoded frame, replacing
it when a newer one is available. The gamepad client checks the local receive
time of the datagram that completed the latest usable decoded frame. The
nominal 500 ms threshold detects missing fresh arrivals under normal
conditions. Measure absolute display latency separately. Delays before the
datagram is read, including buffering in the camera, network or kernel, are
outside this measurement. The video header and telemetry format remain unchanged.

## Optional XIAO Sense microphone

The station sends ASCII `MIC` to UDP 8888 every 500 ms while recording with audio.
The source must match both CONTROL_SOURCE_IP and the video destination.
`MIC_OFF` requests shutdown. The rover expires the request after 1500 ms without renewal.
Neither command arms the motors or renews a motion lease. These packets are unauthenticated.
Audio goes to UDP 5001 on the station. Each 648-byte datagram consists of ASCII `PCM1`,
a little-endian uint32 packet sequence and 320 signed little-endian 16-bit mono samples
at 16 kHz (20 ms). Sequence gaps may cause silence. There is no retransmission.
The operator's first control tick includes an ephemeral audio key. Send it as the first
text message to `/ws/audio`, then send `recording` every 500 ms. Each binary response
is the UDP payload without the four-byte magic. The station closes the relay on
operator disconnect or missing heartbeats.
