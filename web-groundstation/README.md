# OpenFPV Rover Web ground station

A Linux ground station serves a React console over HTTPS on a dedicated Wi-Fi access point. The Rust server exchanges the existing UDP video, telemetry, and control protocol with one rover. The operator's gamepad connects to the browser device. The AP, browser, and rover can work offline.

## Build and test

From this directory, with Rust 1.88 or newer, Node.js 22.12 or newer, and npm:

```sh
cargo test --locked
cargo build --release --locked
cd ui
npm ci
npm run build
npx playwright install chromium
npm test
```

The Chromium test also needs OpenSSL and Linux loopback networking. It uses a synthetic JPEG, an emulated UDP peer, and a virtual gamepad. It does not contact a physical rover.

The video panel remembers **180° 回転** (rotate 180°) and **左右反転** (mirror horizontally) independently per browser. Set `VITE_OPENFPV_ROTATE_VIDEO=1` or `VITE_OPENFPV_MIRROR_VIDEO=1` when running `npm run build` to set either default for new browsers.

Toggle **OSD** to show or hide the overlay. Open **OSD 設定** to select individual indicators and guides. **初期設定に戻す** restores all nine items. The browser remembers these selections even when the overlay is off. The overlay shows the station's control state, recording indicator, Wi-Fi signal and signed left/right PWM telemetry. Bars show magnitude on a 0–255 scale, with amber for reverse. FRAME is time since the browser last drew a frame, not camera-to-display latency. The center marker is fixed. Recordings exclude the overlay.

### Station recording

The Linux service writes WebM clips to its private persistent state directory in `/var/lib/openfpv-groundstation`. Install Python 3 with PyGObject, GStreamer 1.0 introspection, and the base, good and bad plugin sets. Place `deploy/record.py` beside the server executable. The service unit sets `OPENFPV_RECORDINGS` to the writable directory. Keep this directory outside the web root.

With operator access and live video, select **録画開始** and then **録画停止**. Wait for **基地局に保存しました**. The station records up to 20 fps with the orientation selected at start, without OSD. Optional microphone audio is encoded as Opus. Loss of the operator session or five seconds without new video finalizes the clip. Leave the station powered until saving finishes. An abrupt power cut can leave an incomplete .part file. Recording stops below 2 GiB free and never deletes older clips.

Use **基地局の録画一覧** to play or download clips. Other devices can enter the operator passphrase in the library for 30 minutes of read access without taking control. Playback in the console requires disarmed state. Recordings contain private data. Keep them out of Git.

### Browser-only fallback when OPENFPV_RECORDINGS is unset

In desktop Chromium, select **録画開始** (start recording) while the feed is live. Select **録画停止** (stop recording), then **録画を保存（WebM）** (save recording). The file contains the video with the on-screen orientation and is saved on the browser device. Save the clip before closing or reloading the page. A new completed recording replaces the previous download link.

Recording samples the latest displayed frame at up to 20 fps. The live view continues at the incoming frame rate. If control is interrupted, the recording can continue, with silence while the operator audio connection is unavailable.

### Optional dedicated field PC

On Linux, the optional kiosk launcher runs under a dedicated unprivileged account. With `OPENFPV_FIELD_UID` set to its numeric UID and a service-owned `RuntimeDirectory=openfpv-field` (mode 0711), the launcher can request a single-use ticket via `/run/openfpv-field/login.sock`. The station verifies the local UID. Tickets expire after 60 seconds. The browser exchanges the ticket over WSS for a random reconnect key held in the kiosk tab’s session storage. A new ticket exchange or station restart invalidates the previous session for future connections. Restart the launcher after restarting the server. Treat physical access to the field PC as operator access.

The kiosk reconnects after an unexpected control disconnect and requires manual ARM again. Explicitly releasing control stops automatic retries. Select **操縦権を取得** to reclaim it. Other browsers still require the operator passphrase.

### Optional rover audio

After taking operator access, check **車体マイク** before starting a recording. ARM is not required. The option starts off and resets on logout. It uses only the XIAO ESP32S3 Sense onboard PDM microphone (DATA 41, CLK 42). No browser microphone or speaker output is used. The resulting WebM includes Opus audio. Check for **車体マイク録音中** during capture. Missing audio leaves silence while video continues. For browser-only recording, save the clip before reloading.

Update both firmware and station, configure CONTROL_SOURCE_IP to match the station's video address and allow UDP 5001 from the rover. Audio uses a separate connection tied to the current operator. Use an isolated AP because the rover UDP link is unencrypted. The buffer adds delay and synchronization with video is approximate.

## Install on a dedicated Linux ground station

Use NetworkManager, systemd, nftables, OpenSSL, Python 3, and an AP-capable USB Wi-Fi adapter. Leave the management interface on its current connection. Choose an unused private /24 for the AP. For example, an AP at `192.168.50.1` uses `192.168.50.0/24`. Review the installer before running it. It adds a NetworkManager AP profile, limits forwarding and SSH on that AP interface, and uses a dynamic non-root account for the Web service.

Stage these files on the destination outside Git:

| Staged path | Build source |
| --- | --- |
| `openfpv-groundstation` | `target/release/openfpv-groundstation` |
| `ui/` | Contents of `ui/dist/` |
| `deploy/` | Contents of `deploy/` |

Run the installer from the staged directory with the actual USB interface and unused AP address. Enter the AP name and Wi-Fi passphrase at its prompts.

```sh
sudo ./deploy/install.sh USB_WIFI_INTERFACE AP_IPV4_ADDRESS
systemctl status openfpv-groundstation openfpv-groundstation-ap
```

The installer starts the station with no rover assigned. Connect an operator device to the AP. Copy the public CA certificate from `/opt/openfpv-groundstation/openfpv-ca.crt` over the management connection and import it as a trusted CA on that device. Browse to HTTPS on the AP address, port 8443. Chromium users may need to trust the CA in the browser's certificate store. Keep the CA private key and all deployment configuration under `/etc/openfpv-groundstation` on the host.

To connect a rover, configure it with the AP's Wi-Fi details and use firmware compatible with the [UDP protocol](../doc/udp_stream_spec.md). Build with `pio run -e seeed_xiao_esp32s3_prod` when the rover must start on battery power. The debug build waits for a USB serial connection before starting the camera and Wi-Fi. Verify the rover's address on the AP and set `OPENFPV_ROVER_IP` in `/etc/openfpv-groundstation/station.env`. If the firmware uses fixed destination or allowed-control addresses, confirm they match the AP address. Keep the initial `OPENFPV_MAX_PWM=35` limit for the wheels-up check, and restart the Web service:

```sh
sudo systemctl restart openfpv-groundstation
```

Read the generated operator passphrase locally from `/etc/openfpv-groundstation/operator-passphrase`. In a desktop Chromium browser, connect a standard-mapped gamepad and press a gamepad button so it becomes visible to the page. Acquire the operator connection, center the left stick, and select **ARM**. Push that stick vertically for forward or reverse, diagonally for an arc, or horizontally to turn in place. Select **STOP** or press Escape to request a stop. Run the [hardware test plan](../HARDWARE_TEST_PLAN.md) before ground driving.

While disarmed, choose **ARM ボタン** to bind a standard gamepad button (labels follow the F310/Xbox layout). The default is **START**. Select **割り当てなし** to disable gamepad arming. The browser remembers this setting. With a fresh video feed, operator access, window focus and the left stick centered, release the button and then hold it for 0.6 seconds. Each hold requests ARM once. After STOP or a disconnect, release and press again. A held button never automatically rearms the rover.

During a video interruption, **HOLD** keeps the current ARM session at zero PWM as long as operator input and rover acknowledgments continue. There is no fixed HOLD duration. Center the stick until HOLD clears, then move it again. Recovery requires 100 ms of centered input with both displayed frames and zero-command acknowledgments under 200 ms old. The station requests STOP on input timeout (250 ms), no initial zero acknowledgment within 400 ms, or a subsequent acknowledgment gap of 3 s. After STOP, Wi-Fi disconnect or watchdog expiry, ARM manually.

Adjust the starting PWM and throttle curve while disarmed. The browser remembers those settings and submits them at ARM. The station caps requests at `OPENFPV_MAX_PWM`, ramps increases, and commands zero immediately at neutral. Station defaults are configurable with `OPENFPV_START_PWM` (0 by default) and `OPENFPV_THROTTLE_CURVE` (1.0 by default).

For an application-only update, stop the station, replace the executable and UI in `/opt/openfpv-groundstation` with the new build, and start it again. To switch back to the Python ground station, stop the Web service before starting the Python client so both do not bind the video and telemetry ports. Stop the AP service too if the dedicated AP is no longer needed. The installer keeps an initial NetworkManager backup under `/etc/openfpv-groundstation`.

## Read-only API

The AP's viewers can use these HTTPS endpoints. Verify the server with the station's public CA certificate.

| Endpoint | Response |
| --- | --- |
| `GET /api/v1/status` | `connected` reflects a recent control-port PONG. `control_available` indicates a configured rover. `control` is `idle`, `arming`, `armed`, or `stopping`. `rssi_dbm` is the last reported signal strength. `pwm` is the last reported motor command. Companion `*_age_ms` fields measure elapsed time at the station. Telemetry values and ages are null until received. `max_pwm` is the station cap and `drive_profile` gives the station defaults. |
| `GET /api/v1/snapshot.jpg` | Latest assembled JPEG with `Content-Type: image/jpeg`. Returns `503` when there is no frame under 500 ms old. |

Keep host addresses, SSIDs, actual interface identifiers, credentials, keys, certificates, and field-test artifacts in host-local files. Use placeholders in issues, documentation, and deployment examples.
