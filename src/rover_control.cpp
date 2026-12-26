#if !defined(MOTOR_TEST) && !defined(IMU_TEST)

#include "rover_app_shared.h"
#include "wifi_config.h"
#include "control_protocol.h"
#include <esp_system.h>

namespace {

control::Lease motion_lease;

control::Token generateToken() {
  // Control runs with Wi-Fi enabled, so ESP32 hardware RNG has a live entropy source.
  uint8_t random[control::kTokenLength / 2];
  esp_fill_random(random, sizeof(random));
  constexpr char hex[] = "0123456789ABCDEF";
  control::Token token{};
  for (size_t i = 0; i < sizeof(random); ++i) {
    token.text[2 * i] = hex[random[i] >> 4];
    token.text[2 * i + 1] = hex[random[i] & 0x0f];
  }
  return token;
}

inline int clampSpeed(int speed) {
  if (speed > PWM_MAX) return PWM_MAX;
  if (speed < -PWM_MAX) return -PWM_MAX;
  return speed;
}

inline int signOf(int value) {
  if (value > 0) return 1;
  if (value < 0) return -1;
  return 0;
}

inline void setDirPins(int in_a, int in_b, bool forward) {
  if (forward) {
    digitalWrite(in_a, HIGH);
    digitalWrite(in_b, LOW);
  } else {
    digitalWrite(in_a, LOW);
    digitalWrite(in_b, HIGH);
  }
}

void setMotorLeft(int speed) {
  speed = clampSpeed(speed);
  const int mag = speed >= 0 ? speed : -speed;
  if (speed == 0) {
    ledcWrite(LEDC_CH_LEFT, 0);
    digitalWrite(PIN_IN1, LOW);
    digitalWrite(PIN_IN2, LOW);
    return;
  }
  setDirPins(PIN_IN1, PIN_IN2, speed > 0);
  ledcWrite(LEDC_CH_LEFT, mag);
}

void setMotorRight(int speed) {
  speed = clampSpeed(speed);
  const int mag = speed >= 0 ? speed : -speed;
  if (speed == 0) {
    ledcWrite(LEDC_CH_RIGHT, 0);
    digitalWrite(PIN_IN3, LOW);
    digitalWrite(PIN_IN4, LOW);
    return;
  }
  setDirPins(PIN_IN3, PIN_IN4, speed > 0);
  ledcWrite(LEDC_CH_RIGHT, mag);
}

void applyMotorOutputs(int left, int right) {
  g_active_left = clampSpeed(left);
  g_active_right = clampSpeed(right);
  setMotorLeft(g_active_left);
  setMotorRight(g_active_right);
  sendSpeedTelemetryIfNeeded(true);
}

inline float wrap180(float deg) {
  deg = fmodf(deg, 360.0f);
  if (deg > 180.0f) deg -= 360.0f;
  if (deg < -180.0f) deg += 360.0f;
  return deg;
}

void maybeApplyHeadingHold(int &left, int &right) {
  MPU6500Sample sample;
  uint32_t sample_ms = 0;
  if (!g_heading_hold_enabled || !loadImuSample(sample, sample_ms) ||
      millis() - sample_ms > 100) {
    g_heading_hold_active = false;
    return;
  }
  const float yaw = g_yaw_deg.load();

  const int left_sign = signOf(left);
  const int right_sign = signOf(right);
  if (left_sign == 0 || right_sign == 0 || left_sign != right_sign) {
    g_heading_hold_active = false;
    return;
  }

  if (!g_heading_hold_active) {
    g_heading_target_deg = yaw;
    g_heading_hold_active = true;
  }

  const float err = wrap180(g_heading_target_deg - yaw);
  float diff = HEADING_KP * err;
  if (diff > HEADING_CORR_MAX) diff = HEADING_CORR_MAX;
  if (diff < -HEADING_CORR_MAX) diff = -HEADING_CORR_MAX;
  const int corr = static_cast<int>(lrintf(diff));
  left = left_sign > 0 ? max(0, left + corr) : min(0, left + corr);
  right = right_sign > 0 ? max(0, right - corr) : min(0, right - corr);
}

void applyMotorOutputsWithHeading(int left, int right, bool allow_heading) {
  if (allow_heading) {
    maybeApplyHeadingHold(left, right);
  } else {
    g_heading_hold_active = false;
  }
  applyMotorOutputs(left, right);
}

void driveDirect(int left, int right) {
  left = clampSpeed(left);
  right = clampSpeed(right);
  const bool allow_heading = (signOf(left) != 0 && signOf(left) == signOf(right));
  applyMotorOutputsWithHeading(left, right, allow_heading);
}

void ensureWifiConnected() {
  if (WiFi.status() == WL_CONNECTED) return;

  static uint32_t last_attempt = 0;
  const uint32_t now = millis();
  if (now - last_attempt < 5000) return;
  last_attempt = now;

  usb_console::println("WiFi disconnected - attempting reconnect...");
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

}  // namespace

void stopAll() {
  setMotorLeft(0);
  setMotorRight(0);
  g_active_left = 0;
  g_active_right = 0;
  g_heading_hold_active = false;
}

bool telemetryReady() {
  return g_stream_address.load() != 0 && WiFi.status() == WL_CONNECTED;
}

void sendTelemetry(const char *payload) {
  const IPAddress destination(g_stream_address.load());
  if (!static_cast<uint32_t>(destination) || WiFi.status() != WL_CONNECTED || !g_telemetry_mutex) return;
  if (xSemaphoreTake(g_telemetry_mutex, pdMS_TO_TICKS(5)) != pdTRUE) return;
  if (udpTelemetry.beginPacket(destination, TELEMETRY_PORT)) {
    udpTelemetry.write(reinterpret_cast<const uint8_t *>(payload), strlen(payload));
    udpTelemetry.endPacket();
  }
  xSemaphoreGive(g_telemetry_mutex);
}

void sendVideoTelemetry(uint16_t frame_id,
                        uint32_t capture_ts_ms,
                        size_t jpeg_size,
                        uint32_t encode_time_ms,
                        uint32_t send_time_ms,
                        uint16_t lag_frames,
                        bool send_ok) {
#if VIDEO_TELEMETRY
  if (!telemetryReady()) return;
  char msg[96];
  snprintf(msg,
           sizeof(msg),
           "VID id=%u ts=%lu len=%lu enc=%lu send=%lu lag=%u q=%u ok=%u\n",
           frame_id,
           static_cast<unsigned long>(capture_ts_ms),
           static_cast<unsigned long>(jpeg_size),
           static_cast<unsigned long>(encode_time_ms),
           static_cast<unsigned long>(send_time_ms),
           lag_frames,
           lag_frames,
           send_ok ? 1 : 0);
  sendTelemetry(msg);
#else
  (void)frame_id;
  (void)capture_ts_ms;
  (void)jpeg_size;
  (void)encode_time_ms;
  (void)send_time_ms;
  (void)lag_frames;
  (void)send_ok;
#endif
}

void sendSpeedTelemetryIfNeeded(bool force_change) {
  static int last_left = 0;
  static int last_right = 0;
  const uint32_t now = millis();
  const bool changed = force_change &&
                       (g_active_left != last_left || g_active_right != last_right);
  const bool heartbeat = (now - g_last_speed_udp_ms) >= SPEED_HEARTBEAT_MS;
  if (!changed && !heartbeat) return;

  last_left = g_active_left;
  last_right = g_active_right;
  char msg[48];
  snprintf(msg, sizeof(msg), "SPD L=%d R=%d\n", g_active_left, g_active_right);
  sendTelemetry(msg);
  g_last_speed_udp_ms = now;
}

void sendRssiTelemetryIfNeeded() {
  if (!telemetryReady()) return;
  const uint32_t now = millis();
  if (now - g_last_rssi_ms < RSSI_TELEMETRY_MS) return;

  const int32_t rssi = WiFi.RSSI();
  char msg[32];
  snprintf(msg, sizeof(msg), "RSSI %ld\n", static_cast<long>(rssi));
  sendTelemetry(msg);
  g_last_rssi_ms = now;
}

void handleUdpOnce(const IPAddress &operator_ip, bool operator_configured, unsigned epoch) {
  const int packet_size = udpCtrl.parsePacket();
  if (packet_size <= 0) return;
  if (packet_size > control::kMaxCommand) {
    udpCtrl.flush();
    return;
  }
  char raw[control::kMaxCommand];
  const int len = udpCtrl.read(raw, packet_size);
  if (len != packet_size) {
    udpCtrl.flush();
    return;
  }

  const auto cmd = control::parse(raw, len);
  const char *buf = cmd.verb;
  const IPAddress remote_ip = udpCtrl.remoteIP();
  const uint16_t remote_port = udpCtrl.remotePort();
  auto reply = [&](const char *msg) {
    if (udpCtrl.beginPacket(remote_ip, remote_port)) {
      udpCtrl.write(reinterpret_cast<const uint8_t *>(msg), strlen(msg));
      udpCtrl.endPacket();
    }
  };

  if (cmd.kind == control::Kind::Invalid) {
    reply("ERR ARGS\n");
    return;
  }
  if (!strcmp(buf, "PING")) {
    if (!g_fixed_stream_ip && (!operator_configured || remote_ip == operator_ip)) {
      g_stream_address.store(static_cast<uint32_t>(remote_ip));
    }
    reply("PONG\n");
    return;
  }
  if (!operator_configured || remote_ip != operator_ip) {
    reply("ERR SOURCE\n");
    return;
  }
  if (!strcmp(buf, "MIC") || !strcmp(buf, "MIC_OFF")) {
    if (g_stream_address.load() == static_cast<uint32_t>(remote_ip))
      requestMic(!strcmp(buf, "MIC"));
    return;
  }
  if (cmd.kind == control::Kind::Stop) {
    motion_lease.disarm();
    stopAll();
    reply("OK STOP\n");
    sendSpeedTelemetryIfNeeded(true);
    return;
  }
  if (g_disconnect_epoch.load() != epoch || WiFi.status() != WL_CONNECTED) return;
  const uint32_t now = millis();
  if (motion_lease.poll(now)) stopAll();
  if (cmd.kind == control::Kind::Challenge) {
    const auto token = motion_lease.issue(now, cmd.request, generateToken());
    if (!token.present()) {
      reply("ERR ARM BUSY\n");
      return;
    }
    char response[80];
    snprintf(response, sizeof(response), "CHALLENGE %s %s\n", cmd.request.text, token.text);
    reply(response);
    return;
  }
  if (cmd.kind == control::Kind::Arm) {
    if (!motion_lease.confirm(now, cmd.request, cmd.token)) {
      reply("ERR ARM CHALLENGE\n");
      return;
    }
    char response[80];
    snprintf(response, sizeof(response), "OK ARM %s %s\n", cmd.request.text, cmd.token.text);
    reply(response);
    return;
  }
  if (cmd.kind == control::Kind::Motion) {
    const auto result = motion_lease.acceptMotion(now, cmd.token, cmd.sequence);
    const char *status = "ERR SESSION";
    if (result == control::MotionResult::Accepted) {
      driveDirect(cmd.values[0], cmd.values[1]);
      status = "OK DRIVE";
    } else if (result == control::MotionResult::Order) {
      status = "ERR ORDER";
    }
    char response[80];
    snprintf(response, sizeof(response), "%s %s %lu\n",
             status, cmd.token.text, static_cast<unsigned long>(cmd.sequence));
    reply(response);
    return;
  }

  if (!strcmp(buf, "IMU")) {
    if (!g_imu_ready) {
      reply("ERR IMU_OFFLINE\n");
    } else {
      MPU6500Sample sample = {};
      uint32_t sample_ms = 0;
      if (!loadImuSample(sample, sample_ms)) {
        reply("ERR IMU_NO_DATA\n");
      } else {
        (void)sample_ms;
        const float mag = accelMagnitude(sample);
        char resp[120];
        snprintf(resp,
                 sizeof(resp),
                 "IMU AX=%+.2f AY=%+.2f AZ=%+.2f |A|=%.2f GX=%+.1f GY=%+.1f GZ=%+.1f\n",
                 sample.accelX,
                 sample.accelY,
                 sample.accelZ,
                 mag,
                 sample.gyroX,
                 sample.gyroY,
                 sample.gyroZ);
        reply(resp);
      }
    }
  } else if (!strcmp(buf, "IMU ON")) {
    g_imu_telemetry_enabled = true;
    reply("OK IMU ON\n");
  } else if (!strcmp(buf, "IMU OFF")) {
    g_imu_telemetry_enabled = false;
    reply("OK IMU OFF\n");
  } else if (!strcmp(buf, "HH ON") || !strcmp(buf, "HEADING ON")) {
    if (!g_imu_ready) {
      reply("ERR IMU_OFFLINE\n");
    } else {
      g_heading_hold_enabled = true;
      g_heading_hold_active = false;
      reply("OK HEADING HOLD ON\n");
    }
  } else if (!strcmp(buf, "HH OFF") || !strcmp(buf, "HEADING OFF")) {
    g_heading_hold_enabled = false;
    g_heading_hold_active = false;
    reply("OK HEADING HOLD OFF\n");
  } else {
    reply("ERR UNKNOWN\n");
  }
}

void controlTask(void * /*param*/) {
  IPAddress operator_ip;
  bool operator_configured = false;
#ifdef CONTROL_SOURCE_IP
  operator_configured = operator_ip.fromString(CONTROL_SOURCE_IP) &&
                        static_cast<uint32_t>(operator_ip) != 0;
#endif
  unsigned disconnect_epoch = g_disconnect_epoch.load();
  bool socket_ready = false;
  for (;;) {
    const unsigned epoch = g_disconnect_epoch.load();
    const bool online = WiFi.status() == WL_CONNECTED;
    if (!online || epoch != disconnect_epoch) {
      motion_lease.disarm();
      stopAll();
      requestMic(false);
      if (!g_fixed_stream_ip) g_stream_address.store(0);
      if (socket_ready) udpCtrl.stop();
      socket_ready = false;
      disconnect_epoch = epoch;
    }
    if (motion_lease.poll(millis())) {
      stopAll();
      sendSpeedTelemetryIfNeeded(true);
    }
    if (online) {
      if (!socket_ready) socket_ready = udpCtrl.begin(CTRL_PORT);
      if (socket_ready) handleUdpOnce(operator_ip, operator_configured, epoch);
      sendSpeedTelemetryIfNeeded(false);
    }
    vTaskDelay(pdMS_TO_TICKS(1));
  }
}

void wifiTask(void * /*param*/) {
  for (;;) {
    ensureWifiConnected();
    sendRssiTelemetryIfNeeded();
    vTaskDelay(pdMS_TO_TICKS(500));
  }
}

#endif  // !defined(MOTOR_TEST) && !defined(IMU_TEST)
