// Common board definitions for Seeed XIAO ESP32S3 Sense
#pragma once

#include <stdint.h>

// I2C pins for MPU-6500 (GY-6500)
constexpr uint8_t I2C_SDA_PIN = 8;
constexpr uint8_t I2C_SCL_PIN = 9;

// I2C timing/retry parameters
constexpr uint32_t I2C_TIMEOUT_MS = 50;
constexpr uint8_t MAX_I2C_RETRIES = 5;
constexpr uint8_t I2C_DOWNGRADE_FAILS = 3;
constexpr uint32_t I2C_STANDARD_HZ = 100000;   // Fallback speed
constexpr uint32_t I2C_FAST_HZ = 400000;       // Preferred speed
