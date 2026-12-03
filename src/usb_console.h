#pragma once

#include <Arduino.h>

#ifndef ENABLE_USB_SERIAL
#define ENABLE_USB_SERIAL 1
#endif

namespace usb_console {

#if ENABLE_USB_SERIAL

inline void begin(unsigned long baud, uint32_t config = SERIAL_8N1) {
#if defined(ARDUINO_USB_CDC_ON_BOOT)
  (void)config;  // USB CDC ignores serial config framing detail
  Serial.begin(baud);
#else
  Serial.begin(baud, config);
#endif
}

inline void wait_ready() {
  while (!Serial) {
    delay(1);
  }
}

inline void set_debug_output(bool enable) {
  Serial.setDebugOutput(enable);
}

template <typename T>
inline void print(const T& value) {
  Serial.print(value);
}

inline void println() {
  Serial.println();
}

template <typename T>
inline void println(const T& value) {
  Serial.println(value);
}

template <typename... Args>
inline void printf(const char* fmt, Args... args) {
  Serial.printf(fmt, args...);
}

inline bool is_enabled() {
  return true;
}

#else  // ENABLE_USB_SERIAL enabled block

inline void begin(unsigned long, uint32_t = SERIAL_8N1) {}
inline void wait_ready() {}
inline void set_debug_output(bool) {}

template <typename T>
inline void print(const T&) {}

inline void println() {}

template <typename T>
inline void println(const T&) {}

template <typename... Args>
inline void printf(const char*, Args...) {}

inline bool is_enabled() {
  return false;
}

#endif  // ENABLE_USB_SERIAL

}  // namespace usb_console
