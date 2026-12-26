#if !defined(MOTOR_TEST) && !defined(IMU_TEST)
#include "rover_app_shared.h"
#include <driver/i2s.h>

namespace {
constexpr auto port = I2S_NUM_0;
constexpr size_t samples = 320;  // 20 ms of signed 16-bit mono at 16 kHz.
std::atomic<uint32_t> deadline{0};

bool startMic() {
  i2s_config_t config{};
  config.mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM);
  config.sample_rate = 16000;
  config.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  config.channel_format = I2S_CHANNEL_FMT_ONLY_LEFT;
  config.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  config.dma_buf_count = 4;
  config.dma_buf_len = samples;
  if (i2s_driver_install(port, &config, 0, nullptr) != ESP_OK) return false;
  i2s_pin_config_t pins{};
  pins.mck_io_num = pins.bck_io_num = pins.data_out_num = I2S_PIN_NO_CHANGE;
  pins.ws_io_num = 42;
  pins.data_in_num = 41;
  if (i2s_set_pin(port, &pins) == ESP_OK) return true;
  i2s_driver_uninstall(port);
  return false;
}
}  // namespace

void requestMic(bool enabled) {
  deadline.store(enabled ? millis() + 1500 : 0);
}

void audioTask(void *) {
  WiFiUDP audio;
  uint32_t sequence = 0;
  uint8_t packet[8 + samples * 2] = {'P', 'C', 'M', '1'};
  bool active = false;
  for (;;) {
    const uint32_t until = deadline.load();
    const uint32_t target = g_stream_address.load();
    if (!until || static_cast<int32_t>(until - millis()) <= 0 ||
        !target || WiFi.status() != WL_CONNECTED) {
      if (active) {
        i2s_driver_uninstall(port);
        audio.stop();
        active = false;
      }
      // Clear expired leases, including before the next millis() wrap.
      uint32_t old = until;
      if (old) deadline.compare_exchange_strong(old, 0);
      vTaskDelay(pdMS_TO_TICKS(40));
      continue;
    }
    if (!active && !(active = startMic())) {
      vTaskDelay(pdMS_TO_TICKS(500));
      continue;
    }
    size_t bytes = 0;
    if (i2s_read(port, packet + 8, samples * 2, &bytes, pdMS_TO_TICKS(60)) != ESP_OK ||
        bytes != samples * 2) {
      vTaskDelay(pdMS_TO_TICKS(10));
      continue;
    }
    if (!deadline.load() || target != g_stream_address.load()) continue;
    memcpy(packet + 4, &sequence, sizeof(sequence));
    ++sequence;
    if (audio.beginPacket(IPAddress(target), 5001) &&
        audio.write(packet, sizeof(packet)) == sizeof(packet)) audio.endPacket();
  }
}
#endif
