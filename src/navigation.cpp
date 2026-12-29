// SPDX-License-Identifier: Apache-2.0
#if defined(ROVER_M100) || defined(M100_PROBE)
#include "navigation.h"

#include <Arduino.h>
#include <Wire.h>
#include <driver/uart.h>
#ifdef ROVER_M100
#include "rover_app_shared.h"
#include "wifi_config.h"
#endif

namespace {
constexpr uint8_t address = 0x0d;
constexpr uart_port_t gps = UART_NUM_1;
bool startRx() {
  uart_config_t config{};
  config.baud_rate = 115200;
  config.data_bits = UART_DATA_8_BITS;
  config.parity = UART_PARITY_DISABLE;
  config.stop_bits = UART_STOP_BITS_1;
  config.flow_ctrl = UART_HW_FLOWCTRL_DISABLE;
  config.source_clk = UART_SCLK_APB;
  // GPIO43 is deliberately not routed to UART1. No commands or probes to GNSS.
  return uart_param_config(gps, &config) == ESP_OK &&
         uart_set_pin(gps, UART_PIN_NO_CHANGE, 44, UART_PIN_NO_CHANGE, UART_PIN_NO_CHANGE) ==
             ESP_OK &&
         uart_driver_install(gps, 4096, 0, 0, nullptr, 0) == ESP_OK;
}

bool readReg(uint8_t reg, uint8_t* out, uint8_t n) {
  Wire.beginTransmission(address);
  Wire.write(reg);
  if (Wire.endTransmission(false) || Wire.requestFrom(address, n) != n) return false;
  for (int i = 0; i < n; ++i) out[i] = Wire.read();
  return true;
}
bool writeReg(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(address);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}
struct Compass {
  bool enabled = false;
  const char* status = "offline";
  int16_t xyz[3]{};
  uint64_t stamp = 0, next = 0;
  void poll(uint64_t now) {
    if (now < next) return;
    next = now + 20;
    uint8_t b[6]{};
    if (!enabled) {
      next = now + 1000;
      if (!readReg(0x0d, b, 1)) {
        status = "offline";
        return;
      }
      if (*b != 0xff) {
        status = "wrong_id";
        return;
      }
      // Continuous, 50 Hz, 8 G, OSR 512. Check configuration before use.
      if (!writeReg(0x0b, 1) || !writeReg(9, 0x15) || !readReg(9, b, 1) || *b != 0x15) {
        status = "config_error";
        return;
      }
      enabled = true;
      status = "waiting";
      next = now + 25;
      return;
    }
    if (!readReg(6, b, 1)) return lost(now);
    if (!(*b & 3)) {
      if (now - stamp > 500) lost(now);
      return;
    }
    bool overflow = (*b & 2) != 0;
    if (!readReg(0, b, 6)) return lost(now);
    if (overflow) {
      status = "overflow";
      return;
    }
    for (int i = 0; i < 3; i++) xyz[i] = int16_t(b[2 * i] | b[2 * i + 1] << 8);
    status = "ok";
    stamp = now;
  }
  void lost(uint64_t now) {
    status = "io_error";
    enabled = false;
    next = now + 1000;
  }
};
#ifdef ROVER_M100
std::atomic<uint32_t> pwm{0};
#endif

void sensors(void*) {
  const bool uart = startRx();
  const bool bus = Wire.begin(7, 8, 100000);
  Wire.setTimeOut(5);
  Compass mag;
  nav::Ubx decoder;
  nav::Solution fix{};
  uint32_t bytes = 0, good = 0, bad = 0, count = 0, seq = 0;
  uint64_t rx = 0, pvt = 0, sent = 0;
  uint16_t message = 0;
  uint64_t rawMs = 0;
  uint32_t frames = 0;
  nav::Epoch epoch = nav::Epoch::First;
  bool publish = false;
  const uint32_t boot = esp_random();
#ifdef M100_PROBE
  uint64_t dump = 0, captureUntil = 0;
  if (bus) {
    Serial.print("I2C scan:");
    for (uint8_t a = 8; a < 120; a++) {
      Wire.beginTransmission(a);
      if (!Wire.endTransmission()) Serial.printf(" %02X", a);
    }
    Serial.println();
  }
#else
  // Separate socket so sensor transmission cannot hold the control telemetry mutex.
  WiFiUDP tx;
  // Never send location to an arbitrary PING client or a separate video viewer.
  uint32_t station = 0;
#ifdef CONTROL_SOURCE_IP
  IPAddress operator_ip;
  if (operator_ip.fromString(CONTROL_SOURCE_IP)) station = uint32_t(operator_ip);
#endif
#endif
  for (;;) {
    const uint64_t now = esp_timer_get_time() / 1000;
#ifdef M100_PROBE
    // Local USB command only. Never forward monitor input to the receiver.
    if (Serial.available() && Serial.read() == 'r') captureUntil = now + 5000;
#endif
    uint8_t buf[256];
    int n = uart ? uart_read_bytes(gps, buf, sizeof(buf), 0) : 0;
    bool updated = false;
    if (n > 0) {
      rx = now;
      bytes += n;
#ifdef M100_PROBE
      if (now < captureUntil || now >= dump) {
        const int len = now < captureUntil ? n : min(n, 64);
        char hex[513];
        for (int i = 0; i < len; i++) snprintf(hex + 2 * i, 3, "%02X", buf[i]);
        Serial.printf("%s %llu %s\n", now < captureUntil ? "RAW" : "RX", now, hex);
        dump = now + 1000;
      }
#endif
      for (int i = 0; i < n; i++) {
        auto ev = decoder.feed(buf[i], now);
        if (ev == nav::Event::None) continue;
        if (ev == nav::Event::Error) {
          ++bad;
          continue;
        }
        ++good;
        message = decoder.cls * 256 + decoder.id;
#ifdef M100_PROBE
        Serial.printf("UBX %02X-%02X len=%u ms=%llu\n", decoder.cls, decoder.id, decoder.length,
                      now);
#endif
        if (ev != nav::Event::Position) continue;
        const auto& s = decoder.solution;
        rawMs = now;
        ++frames;
        epoch = nav::classify(s.tow, fix.tow, now - pvt, count != 0);
        // A duplicate or invalid observation must never refresh a position.
        if (epoch == nav::Epoch::Range || epoch == nav::Epoch::Backward ||
            epoch == nav::Epoch::Repeat) {
          publish = false;
          continue;
        }
        publish = epoch != nav::Epoch::Resync;
        fix = s;
        pvt = now;
        ++count;
        updated = true;
      }
    }
    if (bus) mag.poll(now);
    if ((updated && now - sent >= 45) || now - sent >= 200) {
      sent = now;
      char pos[360] = "null", field[70] = "null", diag[180] = "null", msg[960];
      if (frames && now - rawMs < 1200) {
        const auto& raw = decoder.solution;
        snprintf(diag, sizeof(diag),
                 "{\"ms\":%llu,\"frames\":%u,\"tow\":%u,\"epoch\":\"%s\","
                 "\"sv\":%u,\"type\":%u,\"flags\":%u,\"valid\":%u,\"invalid_llh\":%s}",
                 rawMs, frames, raw.tow, nav::label(epoch), raw.satellites, raw.type,
                 raw.flags, raw.time_flags, raw.invalid_llh ? "true" : "false");
      }
      if (publish && now - pvt < 1200) {
        snprintf(pos, sizeof(pos),
                 "{\"ms\":%llu,\"tow\":%u,\"type\":%u,\"ok\":%s,\"sv\":%u,"
                 "\"lat\":%d,\"lon\":%d,\"msl\":%d,\"speed\":%d,\"course\":%d,"
                 "\"hacc\":%u,\"vacc\":%u,\"utc\":[%u,%u,%u,%u,%u,%u],\"valid\":%u}",
                 pvt, fix.tow, fix.type, (fix.flags & 1) && !fix.invalid_llh ? "true" : "false",
                 fix.satellites, fix.lat, fix.lon, fix.msl, fix.speed, fix.course, fix.hacc,
                 fix.vacc, fix.year, fix.month, fix.day, fix.hour, fix.minute, fix.second,
                 fix.time_flags);
      }
      if (!strcmp(mag.status, "ok") && now - mag.stamp < 250)
        snprintf(field, sizeof(field), "[%d,%d,%d]", mag.xyz[0], mag.xyz[1], mag.xyz[2]);
#ifdef M100_PROBE
      uint32_t drive = 0;
#else
      uint32_t drive = pwm.load();
#endif
      int size =
          snprintf(msg, sizeof(msg),
                   "NAV1 {\"boot\":%u,\"seq\":%u,\"ms\":%llu,\"uart\":%s,\"rx\":%llu,\"bytes\":%u,"
                   "\"ubx\":%u,\"bad\":%u,\"message\":%u,\"count\":%u,\"pvt\":%s,\"diag\":%s,"
                   "\"mag\":\"%s\",\"mag_ms\":%llu,\"xyz\":%s,\"pwm\":[%d,%d]}",
                   boot, ++seq, now, uart ? "true" : "false", rx, bytes, good, bad, message, count,
                   pos, diag, mag.status, mag.stamp, field, int16_t(drive >> 16), int16_t(drive));
#ifdef M100_PROBE
      Serial.println(msg);
#else
      const uint32_t dest = g_stream_address.load();
      if (size > 0 && size < int(sizeof(msg)) && dest && dest == station &&
          WiFi.status() == WL_CONNECTED && tx.beginPacket(IPAddress(dest), TELEMETRY_PORT)) {
        tx.write(reinterpret_cast<const uint8_t*>(msg), size);
        tx.endPacket();
      }
#endif
    }
    vTaskDelay(pdMS_TO_TICKS(5));
  }
}
}  // namespace

#ifdef M100_PROBE
void setup() {
  // Motor supply must be physically disconnected throughout this test.
  Serial.begin(115200);
  while (!Serial) delay(20);
  delay(500);
  sensors(nullptr);
}
void loop() { delay(1000); }
#else
void navigationPwm(int left, int right) {
  pwm.store(uint32_t(uint16_t(left)) << 16 | uint16_t(right));
}
void startNavigation() {
  if (xTaskCreatePinnedToCore(sensors, "nav", 6144, nullptr, 1, nullptr, 1) != pdPASS)
    usb_console::println("Navigation unavailable");
}
#endif
#endif
