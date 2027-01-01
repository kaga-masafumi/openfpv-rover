# OpenFPV Rover

[日本語](README_ja.md) · [Safety and security](SECURITY.md) · [UDP control and video protocol](doc/udp_stream_spec.md)

[![Apache License 2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**OpenFPV Rover** is a low-cost, open-source experimental FPV rover platform using the XIAO ESP32S3 Sense and a [Rust + React Web ground station](web-groundstation/README.md) on Linux. Drive with a gamepad connected to your browser device while watching live camera video. A dedicated 2.4 GHz access point keeps operation local, even without Internet access. Python tools support diagnostics and measurements; Python is also used for firmware builds (PlatformIO) and the station recording helper (GStreamer).

[![Watch the six-wheel OpenFPV Rover field test on YouTube (English, 40 seconds)](doc/images/field-test-en.jpg)](https://youtu.be/zEXLGNXn83Q)

[▶ Watch in English on YouTube (40 seconds)](https://youtu.be/zEXLGNXn83Q) · [日本語版を見る](https://youtu.be/6pDxbv_slT0)

In this outdoor test, we estimated that the Wi-Fi signal reached **80–100 m**. This estimate does not establish a reliable range for control or video. Delivered frame rate and camera-to-display latency remain unmeasured.

*The rover, operator, laptop and onboard footage were filmed separately. The tracking box and stick diagram were added in editing.*

[Parts and wiring](doc/build.md) · [First drive](doc/startup.md) · [Settings preview](doc/images/settings.png) · [Changelog](CHANGELOG.md)

- **Drive** — Go forward, reverse, steer and pivot. Hold START for 0.6 seconds or select ARM; customize the OSD.
- **Recordings** — Save WebM on the station with optional onboard audio, then play or download clips.
- **Settings** — Choose from eight languages, tune throttle and failsafes, and correct video orientation.
- **Integrations** — Monitor status and snapshots via the [read-only API](web-groundstation/README.md#read-only-api) for external tools and agents.

> With defaults, driving can continue for up to five seconds if only video drops out. Maintain direct sight and keep a physical motor cutoff within reach.

## Estimated build cost (example 2WD rover)

**Budget around ¥9,000–12,000 for the rover itself (including battery), or about ¥10,500–13,500 with a balance charger.** Prices below are Japanese retail listing examples consulted on 2026-12-27 (JPY, excluding shipping); they are not a quote or the actual cost of the six-wheel prototype.

| Part | Example price / source |
| --- | ---: |
| XIAO ESP32S3 Sense (camera and microphone) | [¥2,660 — Akizuki](https://akizukidenshi.com/catalog/g/g118079/) |
| 2WD chassis, 2 gearmotors, 2 wheels and caster | [¥2,680 — High Value Direct](https://store.shopping.yahoo.co.jp/highvalue/stcar-2wd2fl.html) |
| L298N dual motor-driver module | [¥498 — Robotena](https://store.shopping.yahoo.co.jp/robotena/e0065.html) |
| 5 V logic buck converter kit | [¥450 — Akizuki](https://akizukidenshi.com/catalog/g/g109981/) |
| 2S LiPo battery (650 mAh example) | [¥1,168 — RC Matrix](https://rc-matrix.com/SHOP/4-2S-650-35C-XT30-E.html) |
| Listed parts subtotal | ¥7,456 |
| Wiring, connectors, diode, fuse, physical motor cutoff, over-discharge protection and motor-rail regulator if needed | ¥1,500–4,500 (planning allowance, not a verified price) |
| Compatible balance charger, if not already owned (separate) | [¥1,485 — Little Bellanca](https://www.little-bellanca.com/smp/item/20737.html) |

**Ground station (not included):** reuse a suitable Linux PC and browser device if available; a new purchase is additional. Budget separately for an AP-capable USB Wi-Fi adapter (e.g. a [¥1,430 reference market price](https://internet.watch.impress.co.jp/docs/news/2006155.html)) and gamepad (e.g. [¥2,890 retail listing](https://www.ksdenki.com/item?sku=4549550297097)) if needed. These are price references, not verified-compatible peripherals. Verify Linux AP support for the actual adapter and browser Gamepad API support for the controller.

This is an illustrative, untested two-wheel configuration, not a validated shopping cart. Prices, stock and actual costs vary; 4WD/6WD builds may need higher-rated drivers and power supplies. Tools, shipping and optional GNSS module are excluded. Check the [parts and power limits](doc/build.md) before buying: motor voltage (including fully charged battery voltage), combined stall current, driver cooling, charger cell count, current and connector compatibility, and radio/antenna requirements must be verified. Follow the battery manufacturer's charging and handling instructions.

## Web ground station

The [browser-independent rover API and Codex CLI guide](tools/rover-api/README_ja.md) covers timed movement, camera snapshots, read-only GPS, and the experimental waypoint mode.

![Drive console with synthetic test feed](doc/images/drive.png)

*Web console preview with simulated video and telemetry.*

Use the [Rust + React Web ground station](web-groundstation/README.md) for
normal rover operation. Install it on a Linux host with a dedicated Wi-Fi AP,
connect the rover and browser device to that AP, then open the station over
HTTPS. The browser shows live FPV and telemetry and reads a gamepad connected
to the browser device.

After acquiring the operator connection, center the left stick and select
**ARM**. Move the stick up or down to drive forward or backward, diagonally to
curve, or horizontally to turn in place. Adjust the starting PWM and throttle
curve while disarmed. Use **STOP** or Escape to stop. Start with the wheels
raised and follow the [hardware test plan](HARDWARE_TEST_PLAN.md).

## Hardware

The six-wheel prototype in the video uses a XIAO ESP32S3 Sense, an L298N driver and six yellow TT gearmotors, three per side.
Choose your own chassis and motor count, for example 2, 4 or 6 motors grouped by side. A 5 V DC-DC buck converter powers the XIAO on the tested rover. See [parts and power limits](doc/build.md) for compatible drivers and 2S or 3S LiPo selection.
Provide an independent motor cutoff, a Linux station with an AP-capable Wi-Fi adapter and a gamepad.
Confirm your sensor
variant against [Seeed's board documentation](https://wiki.seeedstudio.com/xiao_esp32s3_getting_started/).
Support for each camera revision still requires bench verification.

| Function | XIAO GPIO |
| --- | --- |
| Left motor ENA / IN1 / IN2 | 5 / 1 / 2 |
| Right motor ENB / IN3 / IN4 | 6 / 3 / 4 |
| M100 Pro RX / TX (D6 / D7) | 43 / 44 |
| QMC5883L SDA / SCL (D8 / D9) | 7 / 8 |

Share logic ground between boards. Follow the motor driver and motor ratings.
Remove enable jumpers when driving ENA/ENB from the XIAO, and verify that the
driver stays disabled during boot/reset. Begin with motor power cut and wheels
raised. Check the radio and antenna conditions for both ends before transmitting.

## Build the firmware

Use Python 3.12 on Linux with `python3-venv` for the verified firmware build.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --no-cache-dir platformio==6.1.18
cp -n include/wifi_config.h.example include/wifi_config.h
pio run -e seeed_xiao_esp32s3_prod
```

Edit `include/wifi_config.h` with your local Wi-Fi settings before flashing.
Set `CONTROL_SOURCE_IP` to the **ground station AP's** IPv4 address. Motor
commands remain disabled if this is absent or invalid.
Optionally set `UDP_TARGET_IP` to the **ground station** for a fixed video and
telemetry destination. Otherwise a `PING` registers the destination. With a
configured operator IP, only its `PING` can change the destination. Use the
rover's **own** address in tool arguments such as `--car-host`.

Flash with `pio run -e seeed_xiao_esp32s3_prod -t upload`. This profile starts
on battery power without waiting for USB serial. The development profile
`seeed_xiao_esp32s3` waits for USB CDC and provides diagnostics at 115200 baud.
Optional GNSS and magnetic compass. See [wiring, passive probe and logging (Japanese)](doc/navigation_ja.md) and the [wire format](doc/udp_stream_spec.md). Use `m100_probe` with motor power disconnected for USB diagnostics and `m100` for integrated operation. Hardware validation pending.

Experimental [Smart RTH](web-groundstation/README.md#smart-rth) previews a return along the recorded route. Autonomous motor output is disabled by default.

## Network and control protocol

Use a dedicated trusted Wi-Fi network. Keep all ports private. The rover
receives text commands on UDP 8888 and sends video on UDP 5000 and telemetry
on UDP 8890. An IP allowlist limits the control source. See [SECURITY.md](SECURITY.md)
for authentication limitations and physical safety checks. The Web station
uses `OPENFPV_ROVER_IP` to select the rover. Its HTTPS status and snapshot API
is documented in the [Web ground station guide](web-groundstation/README.md).

## Python diagnostics and measurements

The optional Python desktop clients are retained for diagnostics, bench checks and measurements, rather than normal Web-based operation. Install `tools/requirements.txt` in a Python virtual environment for the
desktop client, HUD, recording, and measurement tools. The desktop launcher
also uses `python3-tk` and OpenCV window support. Stop the Web service before
using a Python receiver on the same UDP ports.

```sh
python tools/find_car.py --iface wlan0
python tools/fpv_gamepad_client.py --car-host ROVER_IP
# Optional desktop launcher
python tools/ground_station_launcher.py
```

Wait for live video, center both sticks, focus the FPV window and press the **A key**
to arm. ESC/Q exits and requests STOP. Loss of recent decoded video stops the
client's control and clears its arm state. Freshness uses the ground-station
receive time of the final chunk of the latest decoded frame. The FPV and HUD
viewers keep one pending decoded frame for display. After video recovery, center the
sticks and explicitly arm again. A detected gamepad removal exits the client.
The CLI's direct-view `--no-video` mode requires `--arm-button INDEX` and
continuous line of sight. The GUI's standalone HUD mode receives video only.

For a stationary bench command check, substitute the rover address and leave
the wheels raised. Use firmware and ground-station tools from the same version.

```sh
python test/main.py --host ROVER_IP --wait-reply PING
python test/main.py --host ROVER_IP --arm --drive 35 35
python test/main.py --host ROVER_IP --stop
```

The bench drive sends one signed PWM pair and requests STOP on exit. The Python
API in `tools.api` requires an explicitly armed `DriveSession` for motion.
STOP, a Wi-Fi disconnect, or watchdog expiry requires a new ARM exchange.
The legacy bare ARM, DRIVE, direction and speed commands cannot move this
firmware. Keep a human in control of arming and stopping. The IP filter and
session IDs provide no cryptographic authentication.

### Video and measurements

Run `tools/udp_viewer.py` for video only or `tools/fpv_hud_viewer.py --car-host
ROVER_IP` for video with telemetry. On one machine use a single receiver for
each UDP port unless explicitly configured otherwise. FPV gamepad recording
uses `--record`. The logging and graphics clients normally share UDP 5000/8890,
so capture measurement runs with the logger as the sole receiver.

```sh
python tools/fpv_log_capture.py --out capture.csv
python tools/fpv_metrics.py --csv capture.csv --label bench
```

Register the receiving PC with PING or configure a fixed target before logging.
VID timestamps support relative delay and jitter estimates. For absolute
glass-to-glass delay, measure the physical reference and display on the same
timebase. See [Hardware test plan](HARDWARE_TEST_PLAN.md).

## Host tests and license

```sh
g++ -std=c++11 -Wall -Wextra -Werror -Iinclude tests/protocol_test.cpp -o /tmp/rover-protocol-test
/tmp/rover-protocol-test
ROVER_PROTOCOL_TEST=/tmp/rover-protocol-test python -m unittest discover -s tests -v
```

Original project code and documentation use [Apache License 2.0](LICENSE). When redistributing, include the license, mark modified files and retain applicable attribution and [NOTICE](NOTICE) information. Earlier grants, including MIT, still apply to the versions distributed under them. See [third-party notices](THIRD_PARTY_NOTICES.md).
