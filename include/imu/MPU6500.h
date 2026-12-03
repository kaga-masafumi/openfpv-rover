// Minimal MPU-6500 driver for ESP32 Arduino (I2C)
#pragma once

#include <Arduino.h>
#include <Wire.h>

struct MPU6500Sample {
  float accelX;
  float accelY;
  float accelZ;
  float gyroX;
  float gyroY;
  float gyroZ;
  float temperatureC;
};

class MPU6500 {
 public:
  MPU6500() = default;

  bool begin(TwoWire &wire, uint8_t sda, uint8_t scl, uint32_t initialHz = 100000);
  bool isReady() const { return ready_; }

  bool read(MPU6500Sample &out);

  // Optional utilities
  bool whoAmI(uint8_t &out);
  bool ping();

  void setClock(uint32_t hz);
  uint32_t clock() const { return busHz_; }
  uint8_t address() const { return addr_; }

 private:
  // Register map
  static constexpr uint8_t ADDR_PRIMARY = 0x68;   // AD0=GND
  static constexpr uint8_t ADDR_SECONDARY = 0x69; // AD0=VCC
  static constexpr uint8_t REG_PWR_MGMT_1 = 0x6B;
  static constexpr uint8_t REG_PWR_MGMT_2 = 0x6C;
  static constexpr uint8_t REG_CONFIG = 0x1A;
  static constexpr uint8_t REG_GYRO_CONFIG = 0x1B;
  static constexpr uint8_t REG_ACCEL_CONFIG = 0x1C;
  static constexpr uint8_t REG_ACCEL_CONFIG2 = 0x1D;
  static constexpr uint8_t REG_ACCEL_XOUT_H = 0x3B;
  static constexpr uint8_t REG_WHO_AM_I = 0x75;

  static constexpr float ACCEL_LSB_PER_G_2G = 16384.0f; // ±2 g
  static constexpr float GYRO_LSB_PER_DPS_250 = 131.0f; // ±250 dps

  bool detectAddress();
  bool writeReg(uint8_t reg, uint8_t val);
  bool readBurst(uint8_t startReg, uint8_t *buf, size_t len);
  bool initialize();

  TwoWire *wire_ = nullptr;
  uint8_t addr_ = ADDR_PRIMARY;
  uint32_t busHz_ = 100000;
  bool ready_ = false;
  uint8_t i2cFailures_ = 0;
  float accelLsbPerG_ = ACCEL_LSB_PER_G_2G;
  float gyroLsbPerDps_ = GYRO_LSB_PER_DPS_250;
};
