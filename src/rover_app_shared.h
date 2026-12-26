#pragma once

#if !defined(MOTOR_TEST) && !defined(IMU_TEST)

#include <Arduino.h>
#include <atomic>
#include "esp_camera.h"
#include "usb_console.h"
#include <WiFi.h>
#include <WiFiUdp.h>
#include <Wire.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>
#include "imu/MPU6500.h"
#include "board_supermini.h"

constexpr uint16_t CTRL_PORT = 8888;
constexpr uint16_t VIDEO_PORT = 5000;
constexpr uint32_t STREAM_INTERVAL_MS = 25;
constexpr uint16_t TELEMETRY_PORT = 8890;
constexpr uint32_t RSSI_TELEMETRY_MS = 2000;

#ifndef VIDEO_GRAB_LATEST
#define VIDEO_GRAB_LATEST 1
#endif
#ifndef VIDEO_FB_COUNT
#define VIDEO_FB_COUNT 2
#endif
#ifndef VIDEO_TELEMETRY
#define VIDEO_TELEMETRY 1
#endif

constexpr uint32_t CONTROL_TASK_STACK = 4096;
constexpr uint32_t VIDEO_TASK_STACK = 6144;
constexpr uint32_t WIFI_TASK_STACK = 3072;
constexpr uint32_t IMU_TASK_STACK = 4096;
constexpr UBaseType_t CONTROL_TASK_PRIO = 4;
constexpr UBaseType_t VIDEO_TASK_PRIO = 3;
constexpr UBaseType_t WIFI_TASK_PRIO = 2;
constexpr UBaseType_t IMU_TASK_PRIO = 2;
constexpr BaseType_t CONTROL_TASK_CORE = 1;
constexpr BaseType_t VIDEO_TASK_CORE = 0;
constexpr BaseType_t WIFI_TASK_CORE = 0;
constexpr BaseType_t IMU_TASK_CORE = 1;

constexpr int PIN_ENA = 5;
constexpr int PIN_IN1 = 1;
constexpr int PIN_IN2 = 2;
constexpr int PIN_ENB = 6;
constexpr int PIN_IN3 = 3;
constexpr int PIN_IN4 = 4;
constexpr uint8_t LEDC_CH_LEFT = 4;
constexpr uint8_t LEDC_CH_RIGHT = 5;
constexpr int PWM_FREQ_HZ = 20000;
constexpr uint8_t PWM_RES_BITS = 8;
constexpr int PWM_MAX = (1 << PWM_RES_BITS) - 1;

constexpr float COMPLEMENTARY_ALPHA = 0.98f;
constexpr uint32_t IMU_TASK_PERIOD_MS = 10;
constexpr uint32_t IMU_CALIBRATION_MS = 2000;
constexpr uint32_t SPEED_HEARTBEAT_MS = 500;
constexpr uint32_t IMU_UDP_INTERVAL_MS = 200;
constexpr float HEADING_KP = 1.4f;
constexpr int HEADING_CORR_MAX = 60;


void requestMic(bool enabled);
void audioTask(void *);

extern WiFiUDP udpCtrl;
extern WiFiUDP udpVideo;
extern volatile uint16_t g_frame_id;
extern std::atomic<uint32_t> g_stream_address;
extern std::atomic<unsigned> g_disconnect_epoch;
extern bool g_fixed_stream_ip;
extern uint32_t g_last_stream_ms;
extern WiFiUDP udpTelemetry;
extern uint32_t g_last_rssi_ms;

extern TaskHandle_t g_control_task;
extern TaskHandle_t g_video_task;
extern TaskHandle_t g_wifi_task;
extern TaskHandle_t g_imu_task;
extern SemaphoreHandle_t g_telemetry_mutex;
extern SemaphoreHandle_t g_imu_mutex;

extern int g_active_left;
extern int g_active_right;

extern MPU6500 g_imu;
extern std::atomic<bool> g_imu_ready;
extern float g_roll_deg;
extern float g_pitch_deg;
extern std::atomic<float> g_yaw_deg;
extern std::atomic<bool> g_imu_telemetry_enabled;
extern float g_gyro_bias_x;
extern float g_gyro_bias_y;
extern float g_gyro_bias_z;
extern MPU6500Sample g_last_imu_sample;
extern bool g_last_imu_sample_valid;
extern uint32_t g_last_imu_sample_ms;
extern uint32_t g_last_speed_udp_ms;
extern bool g_heading_hold_enabled;
extern bool g_heading_hold_active;
extern float g_heading_target_deg;

float accelMagnitude(const MPU6500Sample &sample);
bool imuReadLocked(MPU6500Sample &out);
void storeImuSample(const MPU6500Sample &sample);
bool loadImuSample(MPU6500Sample &out, uint32_t &sample_ms);
bool initImu();
void imuTask(void *param);

bool telemetryReady();
void sendTelemetry(const char *payload);
void sendVideoTelemetry(uint16_t frame_id,
                        uint32_t capture_ts_ms,
                        size_t jpeg_size,
                        uint32_t encode_time_ms,
                        uint32_t send_time_ms,
                        uint16_t lag_frames,
                        bool send_ok);
void sendSpeedTelemetryIfNeeded(bool force_change);
void sendRssiTelemetryIfNeeded();
void stopAll();

bool applyFixedVideoTargetFromConfig();
void streamVideoOnce();

void controlTask(void *param);
void videoTask(void *param);
void wifiTask(void *param);

#endif  // !defined(MOTOR_TEST) && !defined(IMU_TEST)
