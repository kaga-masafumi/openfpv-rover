#if !defined(MOTOR_TEST) && !defined(IMU_TEST)

#include "rover_app_shared.h"
#include "xiao_camera_gpio.h"
#include "wifi_config.h"


WiFiUDP udpCtrl;
WiFiUDP udpVideo;
volatile uint16_t g_frame_id = 0;
std::atomic<uint32_t> g_stream_address{0};
std::atomic<unsigned> g_disconnect_epoch{0};
bool g_fixed_stream_ip = false;
uint32_t g_last_stream_ms = 0;
WiFiUDP udpTelemetry;
uint32_t g_last_rssi_ms = 0;

TaskHandle_t g_control_task = nullptr;
TaskHandle_t g_video_task = nullptr;
TaskHandle_t g_wifi_task = nullptr;
TaskHandle_t g_imu_task = nullptr;
SemaphoreHandle_t g_telemetry_mutex = nullptr;
SemaphoreHandle_t g_imu_mutex = nullptr;

int g_active_left = 0;
int g_active_right = 0;

MPU6500 g_imu;
std::atomic<bool> g_imu_ready{false};
float g_roll_deg = 0.0f;
float g_pitch_deg = 0.0f;
std::atomic<float> g_yaw_deg{0.0f};
std::atomic<bool> g_imu_telemetry_enabled{false};
float g_gyro_bias_x = 0.0f;
float g_gyro_bias_y = 0.0f;
float g_gyro_bias_z = 0.0f;
MPU6500Sample g_last_imu_sample = {};
bool g_last_imu_sample_valid = false;
uint32_t g_last_imu_sample_ms = 0;
uint32_t g_last_speed_udp_ms = 0;
bool g_heading_hold_enabled = false;
bool g_heading_hold_active = false;
float g_heading_target_deg = 0.0f;

void setup() {
  pinMode(PIN_IN1, OUTPUT);
  pinMode(PIN_IN2, OUTPUT);
  pinMode(PIN_IN3, OUTPUT);
  pinMode(PIN_IN4, OUTPUT);
  digitalWrite(PIN_IN1, LOW);
  digitalWrite(PIN_IN2, LOW);
  digitalWrite(PIN_IN3, LOW);
  digitalWrite(PIN_IN4, LOW);

  ledcSetup(LEDC_CH_LEFT, PWM_FREQ_HZ, PWM_RES_BITS);
  ledcSetup(LEDC_CH_RIGHT, PWM_FREQ_HZ, PWM_RES_BITS);
  ledcWrite(LEDC_CH_LEFT, 0);
  ledcWrite(LEDC_CH_RIGHT, 0);
  ledcAttachPin(PIN_ENA, LEDC_CH_LEFT);
  ledcAttachPin(PIN_ENB, LEDC_CH_RIGHT);
  stopAll();
  usb_console::printf("Motor pins ready: ENA=%d IN1=%d IN2=%d | ENB=%d IN3=%d IN4=%d\n",
                      PIN_ENA,
                      PIN_IN1,
                      PIN_IN2,
                      PIN_ENB,
                      PIN_IN3,
                      PIN_IN4);

  usb_console::begin(115200);
  usb_console::wait_ready();
  usb_console::set_debug_output(true);
  usb_console::println();
  usb_console::println("USB console connected.");

  g_telemetry_mutex = xSemaphoreCreateMutex();
  if (!g_telemetry_mutex) {
    usb_console::println("Warning: telemetry mutex init failed (feature disabled)");
  }
  g_imu_mutex = xSemaphoreCreateMutex();
  if (!g_imu_mutex) {
    usb_console::println("Warning: IMU mutex init failed (feature disabled)");
  }

  camera_config_t config = {};
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;
  config.pin_d0 = xiao_camera::data[0];
  config.pin_d1 = xiao_camera::data[1];
  config.pin_d2 = xiao_camera::data[2];
  config.pin_d3 = xiao_camera::data[3];
  config.pin_d4 = xiao_camera::data[4];
  config.pin_d5 = xiao_camera::data[5];
  config.pin_d6 = xiao_camera::data[6];
  config.pin_d7 = xiao_camera::data[7];
  config.pin_xclk = xiao_camera::xclk;
  config.pin_pclk = xiao_camera::pclk;
  config.pin_vsync = xiao_camera::vsync;
  config.pin_href = xiao_camera::href;
  config.pin_sccb_sda = xiao_camera::sda;
  config.pin_sccb_scl = xiao_camera::scl;
  config.pin_pwdn = xiao_camera::power_down;
  config.pin_reset = xiao_camera::reset;
  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size = FRAMESIZE_VGA;
  config.jpeg_quality = 12;
  config.fb_count = VIDEO_FB_COUNT;
#if VIDEO_GRAB_LATEST
  config.grab_mode = CAMERA_GRAB_LATEST;
#else
  config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
#endif
  config.fb_location = CAMERA_FB_IN_PSRAM;

  const esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    usb_console::printf("Camera init failed with error 0x%x", err);
    return;
  }

  WiFi.onEvent([](WiFiEvent_t) { g_disconnect_epoch.fetch_add(1); },
               ARDUINO_EVENT_WIFI_STA_DISCONNECTED);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  WiFi.setSleep(false);
  usb_console::print("Connecting to WiFi ");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    usb_console::print(".");
  }
  usb_console::println("\nWiFi connected!");
  usb_console::print("IP address: ");
  usb_console::println(WiFi.localIP());
  applyFixedVideoTargetFromConfig();

  if (initImu()) {
    usb_console::println("IMU ready");
  } else {
    usb_console::println("IMU not detected; telemetry will be disabled");
  }

  if (udpVideo.begin(0)) {
    usb_console::println("UDP video socket initialised");
  } else {
    usb_console::println("UDP video init failed (using implicit socket)");
  }
  if (udpTelemetry.begin(0)) {
    usb_console::println("UDP telemetry socket initialised");
  } else {
    usb_console::println("UDP telemetry init failed (telemetry send skipped)");
  }

  if (g_fixed_stream_ip) {
    const IPAddress destination(g_stream_address.load());
    usb_console::printf("UDP video ready; fixed target %u.%u.%u.%u:%u\n",
                        destination[0],
                        destination[1],
                        destination[2],
                        destination[3],
                        VIDEO_PORT);
  } else {
    usb_console::print("UDP video ready; target=registered operator IP, port=");
    usb_console::println(VIDEO_PORT);
  }

  if (xTaskCreatePinnedToCore(controlTask,
                              "ctrl",
                              CONTROL_TASK_STACK,
                              nullptr,
                              CONTROL_TASK_PRIO,
                              &g_control_task,
                              CONTROL_TASK_CORE) != pdPASS) {
    usb_console::println("Failed to start control task");
  }
  if (xTaskCreatePinnedToCore(videoTask,
                              "video",
                              VIDEO_TASK_STACK,
                              nullptr,
                              VIDEO_TASK_PRIO,
                              &g_video_task,
                              VIDEO_TASK_CORE) != pdPASS) {
    usb_console::println("Failed to start video task");
  }
  if (xTaskCreatePinnedToCore(wifiTask,
                              "wifi",
                              WIFI_TASK_STACK,
                              nullptr,
                              WIFI_TASK_PRIO,
                              &g_wifi_task,
                              WIFI_TASK_CORE) != pdPASS) {
    usb_console::println("Failed to start Wi-Fi task");
  }
  if (xTaskCreatePinnedToCore(imuTask,
                              "imu",
                              IMU_TASK_STACK,
                              nullptr,
                              IMU_TASK_PRIO,
                              &g_imu_task,
                              IMU_TASK_CORE) != pdPASS) {
    usb_console::println("Failed to start IMU task");
  }
  if (xTaskCreatePinnedToCore(audioTask, "audio", 4096, nullptr, 1, nullptr, 0) != pdPASS) {
    usb_console::println("Microphone unavailable");
  }
}

void loop() {
  vTaskDelay(pdMS_TO_TICKS(1000));
}

#endif  // !defined(MOTOR_TEST) && !defined(IMU_TEST)
