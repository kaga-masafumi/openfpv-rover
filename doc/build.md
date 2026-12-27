# Build a two-wheel OpenFPV Rover

[日本語](build_ja.md) · [Project](../README.md) · [Bench tests](../HARDWARE_TEST_PLAN.md)

The owner drove a battery-powered XIAO ESP32S3 Sense rover with a 5 V converter, a Linux laptop, a USB Wi-Fi adapter and a gamepad. The parts below describe a reproducible **reference design**. Chassis, driver revision, motor ratings, battery, converter model, antenna and camera revision still need identification. The complete build has not been independently replicated.

![Local network and UDP directions](images/network.svg)

The station runs the access point and stores recordings. Its browser can run on the same laptop or another AP client. Keep the unencrypted rover UDP link on a dedicated, trusted network. Check local radio and antenna requirements before transmitting.

## Shopping list

| Qty | Part | Selection and substitutions |
|---:|---|---|
| 1 | XIAO ESP32S3 Sense | Include the Sense camera/microphone expansion and compatible antenna. The bare XIAO lacks this assembly. Check the sensor revision before buying. |
| 1 | Chassis set | Two geared brushed DC motors with matching wheels, caster, mounts, insulated standoffs and battery restraint. |
| 1 | Dual H-bridge | L298N module example with independent ENA/B and four direction inputs. Require 3.3 V input compatibility, suitable flyback protection and enough thermal and current capacity per channel. Different control logic requires firmware changes. |
| 1 each | Protected pack, matched charger, fuse, motor cutoff | Check full-charge voltage, both motors' stall currents, driver voltage drop, wire and switch ratings. Select protection for the actual load. |
| 1 each | 5 V buck, series diode | Allow for battery voltage range, diode drop and peak radio/camera demand. Verify voltage under load. |
| 1 set | Wiring and tools | Rated connectors and motor leads, signal wires, insulation, multimeter, wheel stand, USB-C data cable. |
| 0–1 | MPU6500 | Optional I²C module with 3.3 V-compatible supply and pull-ups. Leave out for the first drive. |
| 1 each | Linux PC, dedicated USB Wi-Fi adapter | NetworkManager, systemd, 2.4 GHz AP mode, separate management connection. Keep more than 2 GiB free for recording. |
| 1 | Standard gamepad | Browser Gamepad API, left stick and START. Test in desktop Chromium. |

## Assemble with power disconnected

Mount the motors symmetrically. Secure the battery low, protect the camera ribbon, attach the antenna and route motor leads away from signal wires. Keep the cutoff accessible. Raise both wheels and leave motor power disconnected.

![GPIO to H-bridge signal map](images/signals.svg)

| Side | Driver terminals in order | XIAO labels | GPIO |
|---|---|---|---|
| Left, OUT1/2 | ENA / IN1 / IN2 | D4 / D0 / D1 | 5 / 1 / 2 |
| Right, OUT3/4 | ENB / IN3 / IN4 | D5 / D2 / D3 | 6 / 3 / 4 |
| Optional IMU | SDA / SCL | D9 / D10 | 8 / 9 |

D4/D5 already carry PWM. Use the firmware's custom I²C pins above. Remove the ENA/ENB jumpers before wiring PWM. Ensure both enables stay low through boot and reset, adding external pull-downs as needed. Check the module schematic for the separate logic-supply jumper. Never feed a 5 V output into a GPIO.

![Separate motor and logic power paths](images/power.svg)

Use a common ground. Only supply the driver motor rail directly from the pack if the full voltage range is suitable. Follow the module manual for logic power and avoid tying regulator outputs together. For external XIAO 5V-pin power, follow [Seeed's instructions](https://wiki.seeedstudio.com/xiao_esp32s3_getting_started/) with the diode anode toward the converter and cathode toward 5V. Check polarity and voltage before connecting the board. Disconnect external power before USB flashing.

## Bring up the system

1. [Install the station and flash the rover](startup.md). Verify video with motor power off.
2. Check [bench acceptance criteria](../HARDWARE_TEST_PLAN.md) before ground operation. Check both wheels' directions individually, STOP and the physical cutoff. If one side runs backwards, isolate power and swap only that motor's two leads.
3. Use an open area in direct sight. Stop and isolate power before touching the drivetrain.
