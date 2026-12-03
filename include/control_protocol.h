// SPDX-License-Identifier: MIT
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace control {
constexpr unsigned kMaxCommand = 127;
constexpr uint32_t kTimeoutMs = 500;

enum class Kind { Invalid, Other, Arm, Stop, Motion };
struct Command {
  Kind kind = Kind::Invalid;
  char verb[kMaxCommand + 1] = {};
  int values[2] = {};
};

inline Command parse(const char *data, size_t size) {
  Command cmd;
  if (size == 0 || size > kMaxCommand) return cmd;
  char line[kMaxCommand + 1] = {};
  while (size && (data[size - 1] == '\r' || data[size - 1] == '\n')) --size;
  for (size_t i = 0; i < size; ++i) {
    char c = data[i];
    if (c < ' ' || c > '~') return cmd;
    line[i] = c >= 'a' && c <= 'z' ? c - 'a' + 'A' : c;
  }

  const char *arg = strchr(line, ' ');
  if (!arg) arg = line + size;
  memcpy(cmd.verb, line, arg - line);

  if (!strcmp(line, "ARM")) cmd.kind = Kind::Arm;
  else if (!strcmp(line, "STOP") || !strcmp(line, "S")) cmd.kind = Kind::Stop;
  else if (!strcmp(cmd.verb, "DRIVE") || !strcmp(cmd.verb, "PWM") ||
           !strcmp(cmd.verb, "SPEED") || !strcmp(cmd.verb, "SPEEDLR")) {
    const bool signed_pwm = !strcmp(cmd.verb, "DRIVE");
    const int count = !strcmp(cmd.verb, "SPEED") ? 1 : 2;
    for (int i = 0; i < count; ++i) {
      if (*arg != ' ') return cmd;
      while (*arg == ' ') ++arg;
      const bool negative = *arg == '-';
      if (*arg == '+' || (negative && signed_pwm)) ++arg;
      if (*arg < '0' || *arg > '9') return cmd;
      int value = 0;
      while (*arg >= '0' && *arg <= '9') {
        value = value * 10 + (*arg++ - '0');
        if (value > 255) return cmd;
      }
      cmd.values[i] = negative ? -value : value;
    }
    while (*arg == ' ') ++arg;
    if (*arg == '\0') cmd.kind = signed_pwm ? Kind::Motion : Kind::Other;
  } else if (!strcmp(line, "F") || !strcmp(line, "FORWARD") ||
             !strcmp(line, "B") || !strcmp(line, "BACK") || !strcmp(line, "BACKWARD") ||
             !strcmp(line, "L") || !strcmp(line, "LEFT") || !strcmp(line, "R") ||
             !strcmp(line, "RIGHT")) {
    cmd.kind = Kind::Motion;
  } else {
    strcpy(cmd.verb, line);
    cmd.kind = Kind::Other;
  }
  return cmd;
}

class Lease {
 public:
  bool armed() const { return armed_; }
  void arm(uint32_t now) {
    if (!armed_) {
      last_motion_ = now;
      armed_ = true;
    }
  }
  void disarm() { armed_ = false; }
  bool expired(uint32_t now) const {
    return armed_ && now - last_motion_ >= kTimeoutMs;
  }
  bool acceptMotion(uint32_t now) {
    if (expired(now)) disarm();
    if (!armed_) return false;
    last_motion_ = now;
    return true;
  }

 private:
  bool armed_ = false;
  uint32_t last_motion_ = 0;
};
}  // namespace control
