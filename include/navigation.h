// SPDX-License-Identifier: Apache-2.0
#pragma once
#include <stdint.h>

namespace nav {
// A receiver adapter may replace this decoder without changing the sensor task.
struct Solution {
  uint32_t tow, hacc, vacc;
  int32_t lat, lon, msl, speed, course;
  uint16_t year;
  uint8_t month, day, hour, minute, second, time_flags, type, flags, satellites;
  bool invalid_llh;
};

// Keep the receiver clock separate from the time a frame arrived on UART.
enum class Epoch { First, Forward, Repeat, Range, Backward, Resync };
inline Epoch classify(uint32_t tow, uint32_t last, uint64_t age, bool seen) {
  constexpr uint32_t week = 604800000;
  if (tow >= week) return Epoch::Range;
  if (!seen) return Epoch::First;
  const uint32_t delta = (tow + week - last) % week;
  if (!delta) return Epoch::Repeat;
  if (delta <= week / 2) return Epoch::Forward;
  return age < 5000 ? Epoch::Backward : Epoch::Resync;
}
inline const char* label(Epoch e) {
  switch (e) {
    case Epoch::First: return "first";
    case Epoch::Forward: return "forward";
    case Epoch::Repeat: return "repeat";
    case Epoch::Range: return "range";
    case Epoch::Backward: return "backward";
    case Epoch::Resync: return "resync";
  }
  return "unknown";
}

inline uint32_t le32(const uint8_t* b) {
  return b[0] | uint32_t(b[1]) << 8 | uint32_t(b[2]) << 16 | uint32_t(b[3]) << 24;
}
inline Solution pvt(const uint8_t* p) {
  return {le32(p),
          le32(p + 40),
          le32(p + 44),
          int32_t(le32(p + 28)),
          int32_t(le32(p + 24)),
          int32_t(le32(p + 36)),
          int32_t(le32(p + 60)),
          int32_t(le32(p + 64)),
          uint16_t(p[4] | p[5] << 8),
          p[6],
          p[7],
          p[8],
          p[9],
          p[10],
          p[11],
          p[20],
          p[21],
          p[23],
          bool(p[78] & 1)};
}

enum class Event { None, Other, Position, Error };
class Ubx {
  uint8_t data[92] = {};
  uint8_t a = 0, b = 0, ca = 0;
  unsigned pos = 0;
  uint32_t last = 0;
  void reset(uint8_t byte) {
    pos = byte == 0xb5 ? 1 : 0;
    a = b = 0;
  }

 public:
  uint8_t cls = 0, id = 0;
  unsigned length = 0;
  Solution solution{};
  Event feed(uint8_t c, uint32_t now) {
    if (now - last > 250) reset(0);
    last = now;
    if (!pos) {
      reset(c);
      return Event::None;
    }
    if (pos == 1) {
      if (c == 0x62)
        pos = 2;
      else
        reset(c);
      return Event::None;
    }
    unsigned i = pos++;
    if (i == 2)
      cls = c;
    else if (i == 3)
      id = c;
    else if (i == 4)
      length = c;
    else if (i == 5) {
      length |= unsigned(c) << 8;
      if (length > 4096) {
        reset(c);
        return Event::Error;
      }
    } else if (i == length + 6) {
      ca = c;
      return Event::None;
    } else if (i == length + 7) {
      bool ok = ca == a && c == b;
      reset(ok ? 0 : c);
      if (!ok) return Event::Error;
      if (cls != 1 || id != 7 || length != sizeof(data)) return Event::Other;
      solution = pvt(data);
      return Event::Position;
    } else if (i - 6 < sizeof(data))
      data[i - 6] = c;
    a += c;
    b += a;
    return Event::None;
  }
};
}  // namespace nav
