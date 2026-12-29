# Build an OpenFPV Rover

[日本語](build_ja.md) · [Project](../README.md) · [Bench tests](../HARDWARE_TEST_PLAN.md)

The tested rover uses a XIAO ESP32S3 Sense, an L298N driver and yellow smart-car DC gearmotors. A DC-DC buck converter supplies 5 V to the XIAO. The station uses a Linux laptop, USB Wi-Fi adapter and gamepad. Choose any suitable chassis. The layouts below are examples. They have not all been tested or independently replicated.

![Local network and UDP directions](images/network.svg)

The station runs the access point and stores recordings. Its browser can run on the same laptop or another AP client. Keep the unencrypted rover UDP link on a dedicated, trusted network. Check local radio and antenna requirements before transmitting.

## Shopping list

| Qty | Part | Selection and substitutions |
|---:|---|---|
| 1 | XIAO ESP32S3 Sense | Include the Sense camera/microphone expansion and compatible antenna. The bare XIAO lacks this assembly. Check the sensor revision before buying. |
| 1 set | Chassis of your choice | Mount the motors and matching wheels securely. Include a caster for a two-wheel build, brackets, insulated standoffs and a battery restraint. |
| 2, 4, 6, … | Yellow smart-car DC gearmotors with wheels | Search for “TT gearmotor”. The exact model and ratings on the tested rover are unconfirmed. |
| As needed | Motor driver (L298N on the tested rover) | Alternatives work with the existing firmware if each channel has one PWM enable and two direction inputs compatible with 3.3 V signals. Check flyback protection, current capacity and cooling. Other control schemes require firmware changes. |
| 1 each | 2S or 3S LiPo, matching balance charger, fuse, motor cutoff | Provide over-discharge protection. Check the voltage limits below and size wiring and switches for the combined stall current of all motors. |
| 1 each | 5 V DC-DC buck converter, series diode | Allow for battery voltage range, diode drop and peak radio/camera demand. Verify voltage under load. |
| 1 set | Wiring and tools | Rated connectors and motor leads, signal wires, insulation, multimeter, wheel stand, USB-C data cable. |
| 0–1 | [HGLRC M100 Pro](navigation_ja.md) | B101 + QMC5883L, 5 V supply, verify 3.3 V logic and pull-ups. |
| 1 each | Linux PC, dedicated USB Wi-Fi adapter | NetworkManager, systemd, 2.4 GHz AP mode, separate management connection. Keep more than 2 GiB free for recording. |
| 1 | Standard gamepad | Browser Gamepad API, left stick and START. Test in desktop Chromium. |

## Choose the motor count

The firmware sends one speed and direction command per side. With one motor per driven wheel, 2WD uses one per side, 4WD uses two and 6WD uses three. Motors on the same side follow the same command.

The diagram shows one L298N module. For each driver channel, add the stall currents of the motors it powers. Check channel and board ratings, cooling and total supply capacity. Use additional channels or a higher-rated driver as needed. Share control signals only within GPIO limits and keep driver outputs separate.

## Assemble with power disconnected

Mount the motors symmetrically. Secure the battery low, protect the camera ribbon, attach the antenna and route motor leads away from signal wires. Keep the cutoff accessible. Raise all wheels and leave motor power disconnected.

![GPIO to H-bridge signal map](images/signals.svg)

| Side | Driver terminals in order | XIAO labels | GPIO |
|---|---|---|---|
| Left, OUT1/2 | ENA / IN1 / IN2 | D4 / D0 / D1 | 5 / 1 / 2 |
| Right, OUT3/4 | ENB / IN3 / IN4 | D5 / D2 / D3 | 6 / 3 / 4 |
| M100 Pro | RX / TX | D6 / D7 | 43 / 44 |
| QMC5883L | SDA / SCL | D8 / D9 | 7 / 8 |

D4/D5 already carry PWM. Use the firmware's custom I²C pins above. Remove the ENA/ENB jumpers before wiring PWM. Ensure both enables stay low through boot and reset, adding external pull-downs as needed. Check the module schematic for the separate logic-supply jumper. Never feed a 5 V output into a GPIO.

**2S and 3S are battery options.** A fully charged [standard LiPo](https://gensace.de/pages/lipo-battery-guide) reaches 8.4 V on 2S or 12.6 V on 3S. Some [yellow TT gearmotors are rated for 3–6 V](https://www.adafruit.com/product/3777). Operation on both packs has not been verified. Check motor, driver board and buck ratings. If needed, add a buck rated for the combined stall current between the cutoff and Driver VS in the diagram. The [L298N voltage drop](https://www.st.com/resource/en/datasheet/l298.pdf) varies with current and cannot regulate motor voltage.

![Separate motor and logic power paths](images/power.svg)

Use a common ground. Only supply the driver motor rail directly from the pack if the full voltage range is suitable. Follow the module manual for logic power and avoid tying regulator outputs together. For external XIAO 5V-pin power, follow [Seeed's instructions](https://wiki.seeedstudio.com/xiao_esp32s3_getting_started/) with the diode anode toward the converter and cathode toward 5V. Check polarity and voltage before connecting the board. Disconnect external power before USB flashing.

## Bring up the system

1. [Install the station and flash the rover](startup.md). Verify video with motor power off.
2. Check [bench acceptance criteria](../HARDWARE_TEST_PLAN.md) before ground operation. Check each wheel’s direction, STOP and the physical cutoff. If a wheel runs backwards, isolate power and swap only that motor's two leads.
3. Use an open area in direct sight. Stop and isolate power before touching the drivetrain.
