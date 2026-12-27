# First boot to first drive

[日本語](startup_ja.md) · [Hardware](build.md) · [Station reference](../web-groundstation/README.md)

Use the same checkout for both ends. Work from the repository root on a dedicated Linux station. Keep the wheels raised, motor power disconnected and external power removed for USB flashing. Read [safety limits](../SECURITY.md) first.

On GitHub, open the selected revision and use Code → Download ZIP. Extract it and open Bash in the folder containing platformio.ini. Run the command blocks in the same shell, stopping on errors.

## 1. Build on Linux

Ubuntu 24.04 example. Install Rust 1.88+, Node.js 22.12+ and npm first. Use system Python for the recording service. The virtual environment below is for PlatformIO.

```sh
sudo apt install curl build-essential pkg-config python3-venv python3-gi python3-gst-1.0 \
  gir1.2-gstreamer-1.0 gstreamer1.0-plugins-{base,good,bad} \
  network-manager dnsmasq-base nftables openssl iproute2
python3 -m venv .venv
.venv/bin/python -m pip install platformio==6.1.18
cargo build --release --locked --manifest-path web-groundstation/Cargo.toml
npm --prefix web-groundstation/ui ci
npm --prefix web-groundstation/ui run build
stage=$(mktemp -d)
cp web-groundstation/target/release/openfpv-groundstation "$stage/"
cp -R web-groundstation/ui/dist "$stage/ui"
cp -R web-groundstation/deploy "$stage/"
nmcli device status
ip -4 route
```

## 2. Install once on a fresh host

Keep the management link separate. Use a disconnected NetworkManager-managed USB adapter with AP support and an unused private /24 ending in .1 for the station. Substitute your values below. Review the installer before running it. It adds a Wi-Fi profile, firewall rules, credentials and system services. Never rerun on an existing installation.

```sh
iface=USB_WIFI_INTERFACE
ap=192.168.50.1
nmcli -g WIFI-PROPERTIES.AP device show "$iface"
sudo bash "$stage/deploy/install.sh" "$iface" "$ap"
systemctl is-active openfpv-groundstation openfpv-groundstation-ap
curl --cacert /opt/openfpv-groundstation/openfpv-ca.crt "https://$ap:8443/api/v1/status"
```

Enter a new SSID and Wi-Fi password at the prompts. Expect two active services and JSON with control unavailable until you assign a rover. Trust only the public CA file above, transferred over a trusted channel, in the operator browser. Never copy the CA key. Open https://192.168.50.1:8443/ using your AP address on the station or an AP client. Check that the browser shows a trusted HTTPS connection.

## 3. Configure and flash

```sh
cp -n include/wifi_config.h.example include/wifi_config.h
```

Edit the ignored header locally. Replace WIFI_SSID and WIFI_PASSWORD with the AP credentials. Uncomment CONTROL_SOURCE_IP and set it to the station AP address. UDP_TARGET_IP may use the same address for fixed delivery. Never commit this file or share firmware binaries containing credentials. Identify the correct USB device and back up existing firmware before overwriting it.

```sh
.venv/bin/pio device list
.venv/bin/pio run -e seeed_xiao_esp32s3_prod
.venv/bin/pio run -e seeed_xiao_esp32s3_prod -t upload --upload-port USB_DEVICE_PATH
```

Substitute the port from the list. If automatic bootloader entry fails, hold BOOT while pressing and releasing RESET, release BOOT, recheck the port and retry. Reset after upload. Disconnect USB before switching to verified battery power. The development profile waits for USB serial. Use prod for battery starts.

## 4. Pair the rover

```sh
python3 tools/find_car.py --iface "$iface"
sudoedit /etc/openfpv-groundstation/station.env
```

Set OPENFPV_ROVER_IP to the **rover's** verified DHCP address. Leave OPENFPV_MAX_PWM=35 for the first check. Restart while stopped. Read the generated operator passphrase privately on the station. It differs from the Wi-Fi password.

```sh
sudo systemctl restart openfpv-groundstation
sudo cat /etc/openfpv-groundstation/operator-passphrase
```

## 5. Test with the wheels clear

![Settings demo / 設定例](images/settings.png)

The screen uses simulated values. Select Settings → Language for English, Japanese, Simplified Chinese, Korean, Spanish, French, German or Brazilian Portuguese. English is the default. Preferences are local to each browser. Failsafe settings saved by a disarmed operator apply station-wide on the next ARM.

1. Press a gamepad button, take control and verify live video. Check left stick positions in Settings. Verify the physical motor cutoff and driver disable on reset before enabling motor power on the stand.
2. Focus Drive, center the left stick and hold START for 0.6 s or click ARM. Move vertically for forward/reverse, diagonally for arcs and horizontally to pivot. Release START and press again, click STOP or press Esc to stop. Use the cutoff if motion persists.
3. Complete the [bench tests](../HARDWARE_TEST_PLAN.md). Confirm zero output and actual wheel stop separately. Keep direct sight. Never assume loss of video stops motion immediately.

**Defaults:** video alone can be absent for 5 seconds while driving continues. HOLD sends zero. The first zero acknowledgment has a 400 ms deadline, subsequent gaps allow 3 s. The rover watchdog is 500 ms and operator input expires at 250 ms. Automatic re-ARM is on within the same operator session. From READY, a new outward movement of 15% resumes motion without centering. Use STOP to cancel recovery.

## 6. Record and diagnose

With live video and control, optionally enable Rover microphone before Record. Stop recording and wait for Saved to station. Disarm to open Recordings and play or download WebM. Files stay under /var/lib/openfpv-groundstation on Linux. Only the rover microphone supplies audio. OSD is excluded. Check consent before recording.

- **No start or video** — Check loaded voltage, prod profile, antenna, AP credentials, DHCP address, UDP destination and competing receivers. Check station logs with journalctl -u openfpv-groundstation. Never post raw logs.
- **Inverted image** — Use Rotate 180° and Mirror separately. Check lettering before recording.
- **PWM changes but wheels stay still** — Check motor power, enables, ground and wiring first. The initial cap of 35 may be below breakaway. With wheels raised, disarm and isolate motor power before each small cap adjustment in station.env and service restart. Retest STOP each time. Set Starting PWM near the measured threshold and increase Curve above 1 for finer low-stick response. The owner's roughly 170/255 starting point is specific to that vehicle.
- **No recording** — Check live video, operator access, free space, GStreamer plugins and service logs. Browser-only mode requires downloading before closing the tab.

## Optional field PC and API

The standard installer requires operator login. For a physically secured station, a dedicated unprivileged desktop account can use OS auto-login and a local launcher. Configure the [field UID and runtime directory](../web-groundstation/README.md#optional-dedicated-field-pc). A launcher running as that user reads a fresh 32-character ticket from the Unix socket and opens the trusted station URL with `#field=TICKET` appended. Never persist, log or share the ticket. Anyone using the unlocked PC can ARM. The account, desktop auto-login and launcher are site-specific and are not installed by this guide.

For monitoring, an AP client can read `GET /api/v1/status` and `GET /api/v1/snapshot.jpg` over HTTPS without operator login. Treat camera access as private. A snapshot returns 503 without a recent frame. Keep agents read-only and motion under human control.
