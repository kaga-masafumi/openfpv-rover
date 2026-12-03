#ifdef IMU_TEST

#include <Arduino.h>
#include <Wire.h>
#include <math.h>
#include "usb_console.h"
#include "imu/MPU6500.h"
#include "board_supermini.h"

static MPU6500 g_imu;

void setup() {
  usb_console::begin(115200);
  usb_console::println();
  usb_console::println("MPU6500 accel/gyro smoke test");

  if (!g_imu.begin(Wire, I2C_SDA_PIN, I2C_SCL_PIN, I2C_FAST_HZ)) {
    usb_console::println("IMU init failed. Check wiring and power.");
    while (true) {
      delay(1000);
    }
  }

  uint8_t who = 0;
  if (g_imu.whoAmI(who)) {
    usb_console::printf("WHO_AM_I=0x%02X (expect 0x70 or 0x68)\n", who);
  }
  usb_console::println("Move/tilt the board; |accel| should be ~1g when still.");
}

void loop() {
  static uint32_t last_ms = 0;
  const uint32_t now = millis();
  if (now - last_ms < 200) return;
  last_ms = now;

  MPU6500Sample s = {};
  if (!g_imu.read(s)) {
    usb_console::println("IMU read failed");
    return;
  }

  const float mag = sqrtf(s.accelX * s.accelX + s.accelY * s.accelY + s.accelZ * s.accelZ);
  const bool accel_ok = (mag > 0.5f && mag < 1.5f);

  usb_console::printf("ACC[g] X=%+.3f Y=%+.3f Z=%+.3f |a|=%.3f  %s\n",
                      s.accelX, s.accelY, s.accelZ, mag,
                      accel_ok ? "ok" : "check sensor");
  usb_console::printf("GYR[dps] X=%+.2f Y=%+.2f Z=%+.2f Temp=%.2fC\n",
                      s.gyroX, s.gyroY, s.gyroZ, s.temperatureC);
}

#endif  // IMU_TEST
