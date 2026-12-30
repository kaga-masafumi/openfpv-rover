# OpenFPV Rover Web ground station

A Linux ground station serves a React console over HTTPS on a dedicated Wi-Fi access point. The Rust server exchanges the existing UDP video, telemetry, and control protocol with one rover. The operator's gamepad connects to the browser device. The AP, browser, and rover can work offline.

[First installation](../doc/startup.md) · [初回セットアップ](../doc/startup_ja.md)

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

Run `OPENFPV_TEST_ARCHIVE=1 npm test -- -g "station archive"` separately with the recording dependencies below to exercise server recording and playback. The Chromium test also needs OpenSSL and Linux loopback networking. It uses a synthetic JPEG, an emulated UDP peer, and a virtual gamepad. It does not contact a physical rover.

### Console

The console starts in English. Use **Settings → Language** to select English, Japanese, Simplified Chinese, Korean, Spanish, French, German or Brazilian Portuguese. All translations work offline. Viewers can change the language without taking control. The choice is saved in this browser for this station URL.

**Drive** opens the live pilot view. Select the expand icon for fullscreen. The assigned ARM button works only here. Disarm before moving to **Recordings** or **Settings**. The recording button remains available on the pilot view. Switching views keeps the capture and operator connection alive.

**Settings** shows the throttle curve, live stick positions, gamepad binding, video orientation and OSD options. These preferences are local to the browser. The failsafe panel is shared across the station. An idle operator can edit the values and select **Save to station**. **Restore defaults** stages defaults for review before saving.

| Failsafe | Range | Default |
| --- | --- | --- |
| Video timeout | 0.5–5 s | 5 s |
| HOLD acknowledgment gap after the first zero acknowledgment | 0.4–3 s | 3 s |
| Automatic re-ARM after a lost rover session | on/off | on |
| New outward stick movement from READY | 10–50% | 15% |

Operator input expiry (250 ms), the initial zero acknowledgment deadline (400 ms), and firmware watchdog (500 ms) are fixed. Disabling automatic re-ARM requires manual ARM after rover session loss. A video-only HOLD can still resume through READY within the original session.

The station loads `failsafe.json` from `OPENFPV_STATE_DIR`, the systemd state directory, or `$HOME/.local/state/openfpv-groundstation` in that order. Missing files use defaults. Invalid files prevent startup. The status API reports `failsafe`. Send `{"type":"configure","failsafe":{"video_stop_ms":5000,"hold_ack_ms":3000,"auto_rearm":true,"resume_percent":15}}` over the authenticated operator WebSocket. A `configured` reply includes the effective values and a result of `saved`, `invalid`, `busy` or `write_error`. Only a successful atomic replacement changes the active settings.

The video panel remembers **Rotate 180°** and **Mirror** independently per browser. Set `VITE_OPENFPV_ROTATE_VIDEO=1` or `VITE_OPENFPV_MIRROR_VIDEO=1` when running `npm run build` to set either default for new browsers.

Toggle **OSD** to show or hide the overlay. Use **Settings → Video & OSD** to select individual indicators and guides. **Reset OSD** restores all nine items. The browser remembers these selections even when the overlay is off. The overlay shows the station's control state, recording indicator, Wi-Fi signal and signed left/right PWM telemetry. Bars show magnitude on a 0–255 scale, with amber for reverse. FRAME is time since the browser last drew a frame, not camera-to-display latency. The center marker is fixed. Recordings exclude the overlay.

### Station recording

The Linux service writes WebM clips to its private persistent state directory in `/var/lib/openfpv-groundstation`. Install Python 3 with PyGObject, GStreamer 1.0 introspection, and the base, good and bad plugin sets. Place `deploy/record.py` beside the server executable. The service unit sets `OPENFPV_RECORDINGS` to the writable directory. Keep this directory outside the web root.

With operator access and live video, select **Record** and then **Stop recording**. Wait for **Saved to station**. The station records up to 20 fps with the orientation selected at start, without OSD. Optional microphone audio is encoded as Opus. Loss of the operator session or five seconds without new video finalizes the clip. Leave the station powered until saving finishes. An abrupt power cut can leave an incomplete .part file. Recording stops below 2 GiB free and never deletes older clips.

Use **Recordings → Station recordings** to play or download clips. Other devices can enter the operator passphrase in the library for 30 minutes of read access without taking control. Playback in the console requires disarmed state. Recordings contain private data. Keep them out of Git.

### Browser-only fallback when OPENFPV_RECORDINGS is unset

In desktop Chromium, select **Record** while the feed is live. Select **Stop recording**, then **Save recording (WebM)**. The file contains the video with the on-screen orientation and is saved on the browser device. Save the clip before closing or reloading the page. A new completed recording replaces the previous download link.

Recording samples the latest displayed frame at up to 20 fps. The live view continues at the incoming frame rate. If control is interrupted, the recording can continue, with silence while the operator audio connection is unavailable.

### Optional dedicated field PC

On Linux, the optional kiosk launcher runs under a dedicated unprivileged account. With `OPENFPV_FIELD_UID` set to its numeric UID and a service-owned `RuntimeDirectory=openfpv-field` (mode 0711), the launcher can request a single-use ticket via `/run/openfpv-field/login.sock`. The station verifies the local UID. Tickets expire after 60 seconds. The browser exchanges the ticket over WSS for a random reconnect key held in the kiosk tab’s session storage. A new ticket exchange or station restart invalidates the previous session for future connections. Restart the launcher after restarting the server. Treat physical access to the field PC as operator access.

The kiosk reconnects after an unexpected control disconnect and requires manual ARM again. Explicitly releasing control stops automatic retries. Select **Take control** to reclaim it. Other browsers still require the operator passphrase.

### Optional rover audio

After taking operator access, check **Rover microphone** before starting a recording. ARM is not required. The option starts off and resets on logout. It uses only the XIAO ESP32S3 Sense onboard PDM microphone (DATA 41, CLK 42). No browser microphone or speaker output is used. The resulting WebM includes Opus audio. Check for **Recording rover audio** during capture. Missing audio leaves silence while video continues. For browser-only recording, save the clip before reloading.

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

While disarmed, choose **ARM button** to bind a standard gamepad button (labels follow the F310/Xbox layout). The default is **START**. Select **Unassigned** to disable gamepad arming. The browser remembers this setting. With a fresh video feed, operator access, window focus and the left stick centered, release the button and then hold it for 0.6 seconds. Release the button and press it again to cancel ARM immediately, including during recovery.

The following timing and recovery behavior assumes the default settings. **Video loss can leave driving enabled for up to five seconds.** Maintain direct sight of the rover and keep a motor power cutoff available. After 500 ms without a fresh displayed frame, VIDEO LOST shows the remaining time. If drive confirmations and browser inputs continue, the latest stick commands still apply until five seconds from station receipt of the last displayed frame. This grace period does not apply to initial ARM, snapshots or recording.

- **HOLD** sends zero PWM at the five-second limit or when drive confirmations age to 400 ms.
- **RECONNECTING** retains driving permission only in the same operator connection. The station requests STOP and negotiates a fresh rover session after link failure, including loss of the first zero acknowledgment for 400 ms or later zero acknowledgments for 3 s. The rover still disarms on Wi-Fi loss or watchdog expiry.
- **READY** requires both a displayed frame and an acknowledged zero command under 200 ms old. The current stick position becomes the baseline. Move outward by 15% of axis travel to drive. Returning toward center updates the baseline without starting motion. Full deflection may require backing off slightly before moving outward.
- STOP, Escape, the assigned button, loss of focus, controller disconnect, input timeout (250 ms) or losing the operator connection revoke permission. Reconnecting a browser or restarting the station requires manual ARM.

The status API and control ticks add `hold`, `reconnecting` and `ready` control states. Operator ticks include `video_remaining_ms` during the video warning and null otherwise.

Adjust the starting PWM and throttle curve while disarmed. The browser remembers those settings and submits them at ARM. The station caps requests at `OPENFPV_MAX_PWM`, ramps increases, and commands zero immediately at neutral. Station defaults are configurable with `OPENFPV_START_PWM` (0 by default) and `OPENFPV_THROTTLE_CURVE` (1.0 by default).

For an application-only update, stop the station, replace the executable and UI in `/opt/openfpv-groundstation` with the new build, and start it again. To switch back to the Python ground station, stop the Web service before starting the Python client so both do not bind the video and telemetry ports. Stop the AP service too if the dedicated AP is no longer needed. The installer keeps an initial NetworkManager backup under `/etc/openfpv-groundstation`.

## Read-only API

The AP's viewers can use these HTTPS endpoints. Verify the server with the station's public CA certificate.

| Endpoint | Response |
| --- | --- |
| `GET /api/v1/status` | `connected` reflects a recent control-port PONG. `control_available` indicates a configured rover. `control` is `idle`, `arming`, `armed`, `hold`, `reconnecting`, `ready` or `stopping`. `rssi_dbm` is the last reported signal strength. `pwm` is the last reported motor command. Companion `*_age_ms` fields measure elapsed time at the station. Telemetry values and ages are null until received. `max_pwm` is the station cap and `drive_profile` gives the station defaults. |
| `GET /api/v1/snapshot.jpg` | Latest assembled JPEG with `Content-Type: image/jpeg`. Returns `503` when there is no frame under 500 ms old. |

Keep host addresses, SSIDs, actual interface identifiers, credentials, keys, certificates, and field-test artifacts in host-local files. Use placeholders in issues, documentation, and deployment examples.

### Field maps

While stopped, open **GPS → OpenStreetMap**. External map access is off by default.
**Online** requests tiles for the visible area, including when following GPS.
For offline use, enter decimal latitude, longitude, or leave the field empty to
use the map center. **Save area** sends one bounding box to Overpass and stores
a simplified 1 km square in this browser's IndexedDB. Reload the panel and
check **Show area** before leaving. Saving again replaces the previous area.
The drive map keeps every valid fix centered. Pan only in the expanded map
while disarmed. **Follow**, closing the expanded map, or arming restores tracking.
On fix loss the marker disappears until a fresh fix arrives. The green arrow is magnetic
heading and the yellow arrow is GPS course. [Field guide (Japanese)](../doc/navigation_ja.md).

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).
Use the default grid or a local raster for sensitive locations. Both online
tile requests and area downloads can reveal the approximate location to their
respective providers. No public raster tiles are prefetched for offline use.

### Compass calibration

With the operator lease and motors disconnected, select **Settings → Sensor
calibration**. Rotate the level vehicle by hand away from metal. Cover 12 sectors
with at least three samples each and 50 total. Aim for 100 samples in 15–30 s.
Review the result within 120 s and save only after checking the axes. Good or
Excellent requires a corrected XY radius coefficient of variation at most 10%.
This measures circularity. Check heading against independent references and test
motor interference separately. A GPS fix is optional for calibration.

Enter a known **magnetic** heading to calculate mounting yaw. Verify the direction
of rotation and the forward heading. Enter local declination in tenths of a degree
(east positive). Blank means unknown. Changes take effect on save, clear the home
and route, and persist across restarts. The private station file `compass.json`
holds current and previous settings. Legacy `OPENFPV_COMPASS` and
`OPENFPV_DECLINATION_DEG` apply only if the file is absent. Legacy calibration
has no measured quality and cannot authorize live RTH.

The authenticated control WebSocket accepts `{"type":"compass","request":{"action":"start"}}`
and actions `finish`, `cancel`, `save`, `restore` and `reset` while idle. Save takes
`candidate`, `yaw_deg`, `invert_y`, nullable `declination` and `verified`.
Only the station computes corrections and quality. Periodic `tick.compass`
contains current settings, sensor readiness and rotation progress. The wire
format for the rover stays unchanged.

### Smart RTH

Experimental, supervised outdoor use only. No obstacle detection or loss-of-link return.
After acquiring control, open GPS while disarmed. Select **SET HOME** and stay still
for ten seconds. Drive manually at least 8 m on clear level ground, stop, disarm
and select **PREVIEW**. Inspect the dashed path, target and proposed steering.
Preview requires no ARM and cannot drive. Cancel to leave preview. Losing the
operator socket clears the route. Navigation logging is independent.

Live driving is **off by default**. Only after checking heading, motor interference,
speed and independent stop on a stand, save the [compass calibration](#compass-calibration), verify mounting,
enter declination and explicitly set `OPENFPV_RTH=enabled`. Never substitute
example values for calibration. After preview, cancel, ARM manually and hold RTH
for two seconds at neutral. Stick input, STOP, an expired fix, missing compass,
loss of drive acknowledgments or reaching the video cutoff aborts and disarms.
There is no automatic retry. The PWM cap cannot guarantee ground speed.
See [test procedure and provisional thresholds](../doc/rth_ja.md).

The operator WebSocket accepts `set_home` and `preview` while idle, and an optional
`rth_hold` flag on validated input ticks. Use the existing `stop` to cancel.
Periodic ticks include `rth` mode, eligibility, home distance/bearing and guidance.
When a route delta arrives, retain the first `offset` points and append `path`.
Keep these coordinates private. The ESP32 protocol is unchanged.


## Observer

The Observer tab takes an operator-approved still image and sends it with one question to the configured Codex App Server. The station requires an idle rover control state. A preview expires after 30 seconds and can be sent once. The browser shows the image alongside its answer. It records the time the browser received the preview and measures elapsed time from submitting the question to receiving the reply. The countdown starts at the capture request and reserves 500 ms for the age of the source frame. The station enforces the final expiry. Starting another capture clears the previous image, including when the camera is offline.

When an operator opens Observer, the existing navigation poll continues to supply live fix status, satellite count, estimated horizontal accuracy and magnetic heading. These readings describe the current rover state and can change after capture. Missing GPS does not block an image question. The app does not append navigation telemetry to the model request. Keep private details out of the question and the image itself.

For a stationary plant trial, take a preview and select the potted plant example with an empty question field. The example only fills in the question. Check the image and edit the question before submitting. Use the center of the pot as the reference for left, center and right, then repeat with the plant out of view.

**Cancel waiting** stops the browser from displaying a late reply. It cannot recall an image already submitted. Capture a new preview to ask again.

### Watch a stationary scene

In Observer, select **Watch**, enter a condition such as “Record when the potted
plant is visible,” choose the image size limit and request budget, and confirm
image sharing. Keep the tab visible and the rover idle. The station sends an
initial image, then checks for a sustained visual change on a local thumbnail.
It waits at least 30 seconds between requests and rechecks after two minutes
without a submission. Each run ends at its request limit or after ten minutes.
A missing or frozen video feed or a failed reply pauses the run. Resume keeps
the original deadline and the remaining request budget. Leaving the tab or
ending the run stops new submissions. An image already submitted can still be
processed externally.

The history keeps up to 24 entries in the current browser, with a thumbnail,
time, model answer, match result and a location when fresh GPS preceded the
frame. A marker shows where the rover was when it observed the scene. The findings map uses local data. Export the history with **Save JSON**.
The request counter counts submission attempts and the byte counter counts the
processed JPEGs reported in successful replies. It excludes protocol overhead
and does not estimate tokens or cost. GPS stays out of the model request.
Bring the station executable, UI and both Python workers to the same revision
when updating a deployment. A live recognition and FPV load comparison is
needed to select a final image size.

Install the executable `tools/ai-agent/observer_worker.py` and its sibling `check_stdio.py` together in a directory readable by the station service. Install Pillow for `/usr/bin/python3`. Set these three station environment variables to absolute paths.

| Variable | Value |
|---|---|
| `OPENFPV_OBSERVER_WORKER` | Installed `observer_worker.py` |
| `OPENFPV_OBSERVER_CODEX` | Codex executable |
| `OPENFPV_OBSERVER_PROFILE` | Private Codex profile authenticated with ChatGPT and accessible to the station service user |

The packaged service uses `DynamicUser` and `ProtectHome`. Put the Observer profile in its private service state directory and authenticate it under the service identity. The CLI test profile in a personal home directory is for the CLI probe. Omit Observer configuration to hide the tab.

To reproduce the browser check with simulated video and model output, build the release binary and UI, then run `OPENFPV_TEST_OBSERVER=1 npm test -- --workers=1 --grep "Observer "` from `ui/`.
