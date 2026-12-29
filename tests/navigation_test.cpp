#include "navigation.h"

#include <cassert>
#include <vector>

using namespace nav;
using Bytes = std::vector<uint8_t>;
Bytes frame(uint8_t id, Bytes data) {
  Bytes out{0xb5, 0x62, 1, id, uint8_t(data.size()), 0};
  out.insert(out.end(), data.begin(), data.end());
  uint8_t a = 0, b = 0;
  for (unsigned i = 2; i < out.size(); i++) {
    a += out[i];
    b += a;
  }
  out.push_back(a);
  out.push_back(b);
  return out;
}
int main() {
  assert(classify(0, 0, 0, false) == Epoch::First);
  assert(classify(0, 0, 500000, true) == Epoch::Repeat);
  assert(classify(0, 604799900, 100, true) == Epoch::Forward);
  assert(classify(604800000, 0, 100, true) == Epoch::Range);
  assert(classify(100, 200, 100, true) == Epoch::Backward);
  assert(classify(100, 200, 5000, true) == Epoch::Resync);
  Ubx decoder;
  uint32_t ms = 0;
  auto send = [&](Bytes data) {
    Event result = Event::None;
    for (auto b : data) result = decoder.feed(b, ms++);
    return result;
  };
  Bytes p(92);
  p[20] = 3;
  p[21] = 1;
  p[23] = 9;
  p[28] = 123;
  p[24] = p[25] = p[26] = p[27] = 255;
  p[36] = 12;
  p[40] = 15;
  p[44] = 32;
  p[60] = 11;
  p[64] = 10;
  send({0x24, 0x47, 0xb5});
  assert(send(frame(7, p)) == Event::Position);
  auto s = decoder.solution;
  assert(s.type == 3 && s.flags == 1 && s.satellites == 9 && s.lat == 123 && s.lon == -1);
  assert(s.msl == 12 && s.speed == 11 && s.course == 10 && s.hacc == 15 && s.vacc == 32);
  p[78] = 1;
  p[21] = 0;
  assert(send(frame(7, p)) == Event::Position && decoder.solution.invalid_llh &&
         !decoder.solution.flags);
  auto bad = frame(7, p);
  bad.back() ^= 0x20;
  assert(send(bad) == Event::Error);
  assert(send(frame(7, Bytes(91))) == Event::Other);
  assert(send(frame(2, Bytes(140))) == Event::Other);
  assert(send({181, 98, 1, 7, 255, 255}) == Event::Error);
  send({181, 98, 1, 7, 92, 0, 1, 2});
  ms += 300;
  assert(send(frame(7, p)) == Event::Position);
}
