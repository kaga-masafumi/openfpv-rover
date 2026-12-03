// SPDX-License-Identifier: MIT
#include "control_protocol.h"
#include "video_protocol.h"

#include <assert.h>
#include <stdio.h>

using control::Kind;

template <size_t N>
control::Command parse(const char (&data)[N]) {
  return control::parse(data, N - 1);
}

int main(int argc, char **) {
  if (argc > 1) {
    uint8_t header[video::kHeaderSize];
    video::encodeHeader(header, 65535, 0, 1, 4);
    fwrite(header, 1, sizeof(header), stdout);
    const uint8_t jpeg[] = {0xff, 0xd8, 0xff, 0xd9};
    fwrite(jpeg, 1, sizeof(jpeg), stdout);
    return 0;
  }

  const auto drive = parse("drive -255 +255\r\n");
  assert(drive.kind == Kind::Motion && drive.values[0] == -255 && drive.values[1] == 255);
  assert(parse("SPEEDLR 0 255").kind == Kind::Other);
  assert(parse("PWM 12 13").kind == Kind::Other);
  assert(parse("SPEED 42").kind == Kind::Other);
  assert(parse("F").kind == Kind::Motion);
  assert(parse("PING").kind == Kind::Other);
  assert(parse("IMU ON").kind == Kind::Other);
  assert(parse("ARM").kind == Kind::Arm);
  assert(parse("STOP").kind == Kind::Stop);
  assert(parse("ARM NOW").kind != Kind::Arm);
  assert(parse("DRIVE -256 0").kind == Kind::Invalid);
  assert(parse("DRIVE 255 99999999999999999999").kind == Kind::Invalid);
  assert(parse("SPEED -1").kind == Kind::Invalid);
  assert(parse("DRIVE 1 1 extra").kind == Kind::Invalid);
  assert(parse("DRIVE 1\n1").kind == Kind::Invalid);
  assert(parse("DRIVE 1\0 1").kind == Kind::Invalid);
  assert(parse("DRIVE 1").kind == Kind::Invalid);
  char oversized[128] = {};
  assert(control::parse(oversized, sizeof(oversized)).kind == Kind::Invalid);

  control::Lease lease;
  assert(!lease.acceptMotion(0));
  lease.arm(100);
  assert(lease.acceptMotion(150));
  lease.arm(400);
  assert(!lease.expired(649));
  assert(lease.expired(650));  // Repeated ARM did not refresh the watchdog.
  assert(!lease.acceptMotion(650));
  assert(!lease.acceptMotion(651));
  lease.arm(700);
  assert(lease.acceptMotion(701));
  lease.disarm();  // STOP or Wi-Fi disconnect.
  assert(!lease.acceptMotion(703));
  lease.arm(UINT32_MAX - 200);
  assert(!lease.expired(298));
  assert(lease.expired(299));

  assert(video::packetCount(0) == 0);
  assert(video::packetCount(1) == 1);
  assert(video::packetCount(1400) == 1);
  assert(video::packetCount(1401) == 2);
  uint8_t header[video::kHeaderSize];
  video::encodeHeader(header, 0xabcd, 1, 2, 1400);
  assert(header[0] == 0xcd && header[1] == 0xab && header[2] == 1 && header[4] == 2);
  assert(header[6] == 0x78 && header[7] == 0x05);
  for (size_t i = 8; i < sizeof(header); ++i) assert(header[i] == 0);
}
