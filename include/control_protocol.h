// SPDX-License-Identifier: Apache-2.0
#pragma once

#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace control {
constexpr unsigned kMaxCommand = 127;
constexpr uint32_t kTimeoutMs = 500;
constexpr uint32_t kChallengeMs = 400;
constexpr unsigned kTokenLength = 32;

struct Token {
  char text[kTokenLength + 1];
  bool present() const { return text[0] != '\0'; }
  bool operator==(const Token &other) const { return strcmp(text, other.text) == 0; }
};

enum class Kind { Invalid, Other, Challenge, Arm, Stop, Motion };
struct Command {
  Kind kind = Kind::Invalid;
  char verb[kMaxCommand + 1] = {};
  Token request{};
  Token token{};
  uint32_t sequence = 0;
  int values[2] = {};
};

inline bool readToken(const char *&arg, Token &token) {
  if (*arg != ' ') return false;
  while (*arg == ' ') ++arg;
  for (unsigned i = 0; i < kTokenLength; ++i) {
    const char c = *arg++;
    if (!((c >= '0' && c <= '9') || (c >= 'A' && c <= 'F'))) return false;
    token.text[i] = c;
  }
  return *arg == '\0' || *arg == ' ';
}

inline bool readNumber(const char *&arg, uint32_t maximum, uint32_t &number) {
  if (*arg < '0' || *arg > '9') return false;
  number = 0;
  while (*arg >= '0' && *arg <= '9') {
    const unsigned digit = *arg++ - '0';
    if (number > maximum / 10 || (number == maximum / 10 && digit > maximum % 10)) {
      return false;
    }
    number = number * 10 + digit;
  }
  return *arg == '\0' || *arg == ' ';
}

inline bool readPwm(const char *&arg, int &pwm) {
  if (*arg != ' ') return false;
  while (*arg == ' ') ++arg;
  const bool negative = *arg == '-';
  if (negative || *arg == '+') ++arg;
  uint32_t magnitude = 0;
  if (!readNumber(arg, 255, magnitude)) return false;
  pwm = negative ? -static_cast<int>(magnitude) : static_cast<int>(magnitude);
  return true;
}

inline Command parse(const char *data, size_t size) {
  Command cmd;
  if (size == 0 || size > kMaxCommand) return cmd;
  char line[kMaxCommand + 1] = {};
  while (size && (data[size - 1] == '\r' || data[size - 1] == '\n')) --size;
  if (!size) return cmd;
  for (size_t i = 0; i < size; ++i) {
    char c = data[i];
    if (c < ' ' || c > '~') return cmd;
    line[i] = c >= 'a' && c <= 'z' ? c - 'a' + 'A' : c;
  }

  const char *arg = strchr(line, ' ');
  if (!arg) arg = line + size;
  memcpy(cmd.verb, line, arg - line);

  if (!strcmp(line, "STOP") || !strcmp(line, "S")) {
    cmd.kind = Kind::Stop;
    return cmd;
  }
  Kind parsed;
  if (!strcmp(cmd.verb, "ARM?")) {
    if (!readToken(arg, cmd.request)) return cmd;
    parsed = Kind::Challenge;
  } else if (!strcmp(cmd.verb, "ARM")) {
    if (!readToken(arg, cmd.request) || !readToken(arg, cmd.token)) return cmd;
    parsed = Kind::Arm;
  } else if (!strcmp(cmd.verb, "DRIVE")) {
    if (!readToken(arg, cmd.token) || *arg != ' ') return cmd;
    while (*arg == ' ') ++arg;
    if (!readNumber(arg, UINT32_MAX, cmd.sequence) || !cmd.sequence ||
        !readPwm(arg, cmd.values[0]) || !readPwm(arg, cmd.values[1])) return cmd;
    parsed = Kind::Motion;
  } else {
    strcpy(cmd.verb, line);
    cmd.kind = Kind::Other;
    return cmd;
  }

  while (*arg == ' ') ++arg;
  if (*arg == '\0') cmd.kind = parsed;
  return cmd;
}

enum class MotionResult { Accepted, Session, Order };

class Lease {
 public:
  bool armed() const { return session_.present(); }

  Token issue(uint32_t now, const Token &request, const Token &fresh) {
    if (armed()) return {};
    if (challenge_.present() && now - issued_at_ < kChallengeMs) {
      if (request == request_) return challenge_;
      return {};
    }
    request_ = request;
    challenge_ = fresh;
    issued_at_ = now;
    return challenge_;
  }

  bool confirm(uint32_t now, const Token &request, const Token &challenge) {
    if (armed() || !challenge_.present() || now - issued_at_ >= kChallengeMs ||
        !(request == request_) || !(challenge == challenge_)) return false;
    session_ = challenge_;
    challenge_ = {};
    last_sequence_ = 0;
    last_motion_ = now;
    return true;
  }

  void disarm() {
    challenge_ = {};
    session_ = {};
  }

  bool expired(uint32_t now) const {
    return armed() && now - last_motion_ >= kTimeoutMs;
  }

  bool poll(uint32_t now) {
    if (challenge_.present() && now - issued_at_ >= kChallengeMs) challenge_ = {};
    if (!expired(now)) return false;
    disarm();
    return true;
  }

  MotionResult acceptMotion(uint32_t now, const Token &session, uint32_t sequence) {
    poll(now);
    if (!armed() || !(session == session_)) return MotionResult::Session;
    if (sequence <= last_sequence_) return MotionResult::Order;
    last_sequence_ = sequence;
    last_motion_ = now;
    return MotionResult::Accepted;
  }

 private:
  Token request_{};
  Token challenge_{};
  Token session_{};
  uint32_t issued_at_ = 0;
  uint32_t last_sequence_ = 0;
  uint32_t last_motion_ = 0;
};
}  // namespace control
