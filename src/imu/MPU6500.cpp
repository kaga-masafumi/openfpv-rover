#include "imu/MPU6500.h"
#include "../board_supermini.h"

bool MPU6500::begin(TwoWire &wire, uint8_t sda, uint8_t scl, uint32_t initialHz) {
  wire_ = &wire;
  wire_->begin(sda, scl);
  wire_->setTimeOut(I2C_TIMEOUT_MS);
  setClock(initialHz);

  if (!detectAddress()) {
    ready_ = false;
    return false;
  }
  ready_ = initialize();
  return ready_;
}

void MPU6500::setClock(uint32_t hz) {
  busHz_ = hz;
  if (wire_) {
    wire_->setClock(hz);
  }
}

bool MPU6500::ping() {
  wire_->beginTransmission(addr_);
  return wire_->endTransmission() == 0;
}

bool MPU6500::detectAddress() {
  const uint8_t candidates[] = {ADDR_PRIMARY, ADDR_SECONDARY};
  for (const auto c : candidates) {
    addr_ = c;
    if (ping()) {
      return true;
    }
  }
  return false;
}

bool MPU6500::writeReg(uint8_t reg, uint8_t val) {
  wire_->beginTransmission(addr_);
  wire_->write(reg);
  wire_->write(val);
  return wire_->endTransmission() == 0;
}

bool MPU6500::readBurst(uint8_t startReg, uint8_t *buf, size_t len) {
  for (uint8_t attempt = 0; attempt < MAX_I2C_RETRIES; ++attempt) {
    wire_->beginTransmission(addr_);
    wire_->write(startReg);
    if (wire_->endTransmission(false) != 0) { // Repeated-START
      delayMicroseconds(300);
      continue;
    }
    // Disambiguate overload: use (uint8_t, size_t, bool)
    const size_t req = wire_->requestFrom(static_cast<uint8_t>(addr_), static_cast<size_t>(len), true);
    if (req != len) {
      delayMicroseconds(300);
      continue;
    }
    for (size_t i = 0; i < len; ++i) buf[i] = wire_->read();
    i2cFailures_ = 0;
    return true;
  }

  // Recover I2C bus and possibly downgrade speed
  wire_->end();
  delay(2);
  wire_->begin(I2C_SDA_PIN, I2C_SCL_PIN);
  wire_->setTimeOut(I2C_TIMEOUT_MS);
  wire_->setClock(busHz_);

  if (++i2cFailures_ >= I2C_DOWNGRADE_FAILS && busHz_ != I2C_STANDARD_HZ) {
    busHz_ = I2C_STANDARD_HZ;
    wire_->setClock(busHz_);
    i2cFailures_ = 0;
  }
  return false;
}

bool MPU6500::whoAmI(uint8_t &out) {
  uint8_t v = 0;
  if (!readBurst(REG_WHO_AM_I, &v, 1)) return false;
  out = v;
  return true;
}

bool MPU6500::initialize() {
  // Reset
  if (!writeReg(REG_PWR_MGMT_1, 0x80)) return false;
  delay(100);
  if (!writeReg(REG_PWR_MGMT_1, 0x01)) return false; // Auto select PLL
  if (!writeReg(REG_PWR_MGMT_2, 0x00)) return false; // Enable all

  uint8_t who = 0;
  if (!whoAmI(who)) return false;
  if (who != 0x70 && who != 0x68) return false;

  // ±250 dps, ±2 g, and bandwidth config
  if (!writeReg(REG_GYRO_CONFIG, 0x00)) return false;
  if (!writeReg(REG_ACCEL_CONFIG, 0x00)) return false;
  if (!writeReg(REG_ACCEL_CONFIG2, 0x03)) return false; // ~41 Hz accel DLPF
  if (!writeReg(REG_CONFIG, 0x03)) return false;       // ~44 Hz gyro DLPF

  accelLsbPerG_ = ACCEL_LSB_PER_G_2G;
  gyroLsbPerDps_ = GYRO_LSB_PER_DPS_250;
  return true;
}

bool MPU6500::read(MPU6500Sample &out) {
  uint8_t raw[14] = {0};
  if (!readBurst(REG_ACCEL_XOUT_H, raw, sizeof(raw))) return false;

  auto toInt16 = [](uint8_t high, uint8_t low) -> int16_t {
    return static_cast<int16_t>((high << 8) | low);
  };

  const int16_t ax = toInt16(raw[0], raw[1]);
  const int16_t ay = toInt16(raw[2], raw[3]);
  const int16_t az = toInt16(raw[4], raw[5]);
  const int16_t tr = toInt16(raw[6], raw[7]);
  const int16_t gx = toInt16(raw[8], raw[9]);
  const int16_t gy = toInt16(raw[10], raw[11]);
  const int16_t gz = toInt16(raw[12], raw[13]);

  out.accelX = ax / accelLsbPerG_;
  out.accelY = ay / accelLsbPerG_;
  out.accelZ = az / accelLsbPerG_;
  out.gyroX = gx / gyroLsbPerDps_;
  out.gyroY = gy / gyroLsbPerDps_;
  out.gyroZ = gz / gyroLsbPerDps_;
  out.temperatureC = (tr / 340.0f) + 36.53f;
  return true;
}
