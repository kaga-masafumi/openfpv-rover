#if !defined(MOTOR_TEST) && !defined(IMU_TEST)

#include "rover_app_shared.h"

float accelMagnitude(const MPU6500Sample &sample) {
  return sqrtf(sample.accelX * sample.accelX +
               sample.accelY * sample.accelY +
               sample.accelZ * sample.accelZ);
}

bool imuReadLocked(MPU6500Sample &out) {
  if (!g_imu_ready) return false;
  if (!g_imu_mutex) return false;
  if (xSemaphoreTake(g_imu_mutex, pdMS_TO_TICKS(5)) != pdTRUE) {
    return false;
  }
  const bool ok = g_imu.read(out);
  xSemaphoreGive(g_imu_mutex);
  return ok;
}

void storeImuSample(const MPU6500Sample &sample) {
  if (!g_imu_mutex) return;
  if (xSemaphoreTake(g_imu_mutex, pdMS_TO_TICKS(2)) != pdTRUE) {
    return;
  }
  g_last_imu_sample = sample;
  g_last_imu_sample_valid = true;
  g_last_imu_sample_ms = millis();
  xSemaphoreGive(g_imu_mutex);
}

bool loadImuSample(MPU6500Sample &out, uint32_t &sample_ms) {
  if (!g_imu_mutex) return false;
  if (xSemaphoreTake(g_imu_mutex, pdMS_TO_TICKS(5)) != pdTRUE) {
    return false;
  }
  const bool valid = g_last_imu_sample_valid;
  if (valid) {
    out = g_last_imu_sample;
    sample_ms = g_last_imu_sample_ms;
  }
  xSemaphoreGive(g_imu_mutex);
  return valid;
}

bool initImu() {
  usb_console::println("Initializing MPU6500 (I2C SDA=GPIO8 SCL=GPIO9)...");
  g_imu_ready = g_imu.begin(Wire, I2C_SDA_PIN, I2C_SCL_PIN, I2C_FAST_HZ);
  if (!g_imu_ready) {
    usb_console::println("MPU6500 init failed");
    return false;
  }
  uint8_t who = 0;
  if (g_imu.whoAmI(who)) {
    usb_console::printf("MPU6500 detected (WHO_AM_I=0x%02X) at %lu Hz\n",
                        who, static_cast<unsigned long>(g_imu.clock()));
  } else {
    usb_console::println("MPU6500 WHO_AM_I read failed");
  }
  return g_imu_ready;
}

void imuTask(void * /*param*/) {
  if (!g_imu_ready && !initImu()) {
    usb_console::println("IMU task exiting: device not ready");
    vTaskDelete(nullptr);
    return;
  }

  usb_console::println("MPU6500 calibrating gyro bias (2s)...");
  uint32_t calib_start = millis();
  uint32_t samples = 0;
  float sum_x = 0.0f;
  float sum_y = 0.0f;
  float sum_z = 0.0f;
  MPU6500Sample sample = {};
  while (millis() - calib_start < IMU_CALIBRATION_MS) {
    if (imuReadLocked(sample)) {
      sum_x += sample.gyroX;
      sum_y += sample.gyroY;
      sum_z += sample.gyroZ;
      storeImuSample(sample);
      ++samples;
    }
    vTaskDelay(pdMS_TO_TICKS(5));
  }
  if (samples > 0) {
    g_gyro_bias_x = sum_x / samples;
    g_gyro_bias_y = sum_y / samples;
    g_gyro_bias_z = sum_z / samples;
  }
  usb_console::printf("Gyro bias: x=%.3f y=%.3f z=%.3f (n=%lu)\n",
                      g_gyro_bias_x,
                      g_gyro_bias_y,
                      g_gyro_bias_z,
                      static_cast<unsigned long>(samples));

  if (imuReadLocked(sample)) {
    storeImuSample(sample);
    g_roll_deg = atan2f(sample.accelY, sample.accelZ) * 180.0f / PI;
    g_pitch_deg = atan2f(-sample.accelX,
                         sqrtf(sample.accelY * sample.accelY +
                               sample.accelZ * sample.accelZ)) *
                  180.0f / PI;
    g_yaw_deg = 0.0f;
  }

  TickType_t last_wake = xTaskGetTickCount();
  uint64_t last_us = esp_timer_get_time();
  uint32_t last_imu_udp_ms = 0;
  for (;;) {
    vTaskDelayUntil(&last_wake, pdMS_TO_TICKS(IMU_TASK_PERIOD_MS));
    const uint64_t now_us = esp_timer_get_time();
    float dt = static_cast<float>(now_us - last_us) / 1000000.0f;
    last_us = now_us;
    if (dt <= 0.0f || dt > 0.5f) {
      dt = IMU_TASK_PERIOD_MS / 1000.0f;
    }

    if (!imuReadLocked(sample)) {
      continue;
    }
    storeImuSample(sample);

    const float accel_roll = atan2f(sample.accelY, sample.accelZ) * 180.0f / PI;
    const float accel_pitch = atan2f(-sample.accelX,
                                     sqrtf(sample.accelY * sample.accelY +
                                           sample.accelZ * sample.accelZ)) *
                             180.0f / PI;
    const float gx = sample.gyroX - g_gyro_bias_x;
    const float gy = sample.gyroY - g_gyro_bias_y;
    const float gz = sample.gyroZ - g_gyro_bias_z;

    g_roll_deg = COMPLEMENTARY_ALPHA * (g_roll_deg + gx * dt) +
                 (1.0f - COMPLEMENTARY_ALPHA) * accel_roll;
    g_pitch_deg = COMPLEMENTARY_ALPHA * (g_pitch_deg + gy * dt) +
                  (1.0f - COMPLEMENTARY_ALPHA) * accel_pitch;
    float yaw = g_yaw_deg.load() + gz * dt;
    if (yaw < 0.0f) yaw += 360.0f;
    if (yaw >= 360.0f) yaw = fmodf(yaw, 360.0f);
    g_yaw_deg.store(yaw);

    if (g_imu_telemetry_enabled && telemetryReady()) {
      const uint32_t now_ms = millis();
      if ((uint32_t)(now_ms - last_imu_udp_ms) >= IMU_UDP_INTERVAL_MS) {
        char msg[80];
        snprintf(msg,
                 sizeof(msg),
                 "IMU R=%+5.2f P=%+5.2f Y=%+6.2f\n",
                 g_roll_deg,
                 g_pitch_deg,
                 yaw);
        sendTelemetry(msg);
        last_imu_udp_ms = now_ms;
      }
    }
  }
}

#endif  // !defined(MOTOR_TEST) && !defined(IMU_TEST)
