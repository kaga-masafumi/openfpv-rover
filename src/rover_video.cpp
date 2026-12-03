#if !defined(MOTOR_TEST) && !defined(IMU_TEST)

#include "rover_app_shared.h"
#include "wifi_config.h"
#include "video_protocol.h"

namespace {

uint16_t calcVideoLagFrames(uint32_t now_ms) {
  if (g_last_stream_ms == 0) return 0;
  const uint32_t elapsed = now_ms - g_last_stream_ms;
  if (elapsed <= STREAM_INTERVAL_MS) return 0;
  return static_cast<uint16_t>(((elapsed + STREAM_INTERVAL_MS - 1) / STREAM_INTERVAL_MS) - 1);
}

}  // namespace

bool applyFixedVideoTargetFromConfig() {
#ifdef UDP_TARGET_IP
  IPAddress fixed;
  if (fixed.fromString(UDP_TARGET_IP)) {
    g_stream_address.store(static_cast<uint32_t>(fixed));
    g_fixed_stream_ip = true;
    usb_console::printf("UDP video target locked to %u.%u.%u.%u:%u (wifi_config.h)\n",
                        fixed[0],
                        fixed[1],
                        fixed[2],
                        fixed[3],
                        VIDEO_PORT);
    return true;
  }
  usb_console::printf("Invalid UDP_TARGET_IP \"%s\"; falling back to dynamic registration\n",
                      UDP_TARGET_IP);
#endif
  return false;
}

void streamVideoOnce() {
  const uint32_t address = g_stream_address.load();
  if (!address) return;
  const IPAddress destination(address);
  if (WiFi.status() != WL_CONNECTED) return;

  const uint32_t now = millis();
  if (now - g_last_stream_ms < STREAM_INTERVAL_MS) return;

  const uint16_t frame_id = g_frame_id;
  const uint16_t lag_frames = calcVideoLagFrames(now);

  const uint32_t capture_start = millis();
  camera_fb_t *fb = esp_camera_fb_get();
  const uint32_t capture_done = millis();
  if (!fb) {
    g_last_stream_ms = now;
    return;
  }

  const uint32_t capture_ts_ms = capture_done;
  const uint32_t encode_time_ms = capture_done - capture_start;
  const size_t jpeg_size = fb->len;

  const size_t packet_count = video::packetCount(fb->len);
  if (packet_count == 0 || packet_count > video::kMaxPackets) {
    esp_camera_fb_return(fb);
    ++g_frame_id;
    g_last_stream_ms = now;
    return;
  }
  const uint16_t total_packets = static_cast<uint16_t>(packet_count);
  bool send_ok = true;
  const uint32_t send_start = millis();
  for (uint16_t packet_id = 0; packet_id < total_packets; ++packet_id) {
    const size_t offset = (size_t)packet_id * video::kChunk;
    const uint16_t data_len =
        static_cast<uint16_t>(min((size_t)video::kChunk, fb->len - offset));

    uint8_t header[video::kHeaderSize];
    video::encodeHeader(header, frame_id, packet_id, total_packets, data_len);

    if (!udpVideo.beginPacket(destination, VIDEO_PORT)) {
      send_ok = false;
      break;
    }
    if (udpVideo.write(header, sizeof(header)) != sizeof(header) ||
        udpVideo.write(fb->buf + offset, data_len) != data_len ||
        udpVideo.endPacket() == 0) {
      send_ok = false;
      break;
    }
    vTaskDelay(pdMS_TO_TICKS(1));
  }
  const uint32_t send_time_ms = millis() - send_start;

  esp_camera_fb_return(fb);
  sendVideoTelemetry(frame_id,
                     capture_ts_ms,
                     jpeg_size,
                     encode_time_ms,
                     send_time_ms,
                     lag_frames,
                     send_ok);
  if (!send_ok) {
    usb_console::println("UDP video send failed; will retry");
    vTaskDelay(pdMS_TO_TICKS(5));
  }
  g_frame_id++;
  g_last_stream_ms = now;
}

void videoTask(void * /*param*/) {
  for (;;) {
    streamVideoOnce();
    vTaskDelay(pdMS_TO_TICKS(1));
  }
}

#endif  // !defined(MOTOR_TEST) && !defined(IMU_TEST)
