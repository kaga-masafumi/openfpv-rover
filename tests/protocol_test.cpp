// SPDX-License-Identifier: Apache-2.0
#include "control_protocol.h"
#include "video_protocol.h"

#include <assert.h>
#include <stdio.h>

using control::Kind;

template <size_t N>
control::Command parse(const char (&data)[N]) {
  return control::parse(data, N - 1);
}

using control::MotionResult;
using control::Token;

constexpr Token request_a{"00000000000000000000000000000001"};
constexpr Token request_b{"00000000000000000000000000000002"};
constexpr Token token_a{"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"};
constexpr Token token_b{"BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"};

void arm(control::Lease &lease, uint32_t now, const Token &request, const Token &token) {
  assert(lease.issue(now, request, token) == token);
  assert(lease.confirm(now, request, token));
}

void testInvalidatedSessions() {
  control::Lease lease;
  arm(lease, 100, request_a, token_a);
  assert(lease.acceptMotion(110, token_a, 1) == MotionResult::Accepted);
  lease.disarm();  // STOP or disconnect.
  assert(!lease.confirm(111, request_a, token_a));
  assert(lease.acceptMotion(112, token_a, 2) == MotionResult::Session);

  // A delayed challenge request can only obtain a new, unconfirmed token.
  assert(lease.issue(120, request_a, token_b) == token_b);
  assert(!lease.confirm(121, request_a, token_a));
  assert(!lease.armed());
  lease.disarm();  // STOP while ARM is pending.
  assert(!lease.confirm(122, request_a, token_b));

  control::Lease rebooted;
  assert(!rebooted.confirm(0, request_a, token_a));
  assert(rebooted.acceptMotion(0, token_a, 3) == MotionResult::Session);
  arm(rebooted, 10, request_b, token_b);
  assert(rebooted.acceptMotion(11, token_a, 4) == MotionResult::Session);
  assert(rebooted.acceptMotion(12, token_b, 1) == MotionResult::Accepted);

  rebooted.disarm();
  assert(!rebooted.confirm(13, request_b, token_b));
  assert(rebooted.acceptMotion(14, token_b, 2) == MotionResult::Session);
}

void testChallengeDeadlineAndOneUse() {
  control::Lease lease;
  const uint32_t start = UINT32_MAX - 200;
  assert(lease.issue(start, request_a, token_a) == token_a);
  assert(!lease.issue(100, request_b, token_b).present());
  assert(lease.issue(198, request_a, token_b) == token_a);
  assert(!lease.confirm(199, request_a, token_a));  // 400 ms including rollover.
  assert(!lease.poll(199));
  // Periodic polling discards expired pending state before a full clock cycle.
  assert(!lease.confirm(start + 1, request_a, token_a));
  assert(lease.issue(200, request_a, token_b) == token_b);
  assert(!lease.confirm(201, request_b, token_b));
  assert(!lease.confirm(202, request_a, token_a));
  assert(lease.confirm(203, request_a, token_b));
  assert(!lease.confirm(204, request_a, token_b));
  assert(!lease.issue(205, request_b, token_a).present());
  assert(lease.expired(703));  // Duplicate ARM did not renew the watchdog.
}

void testOrderingAndWatchdog() {
  control::Lease lease;
  arm(lease, 100, request_a, token_a);
  assert(lease.acceptMotion(110, token_a, 8) == MotionResult::Accepted);
  assert(lease.acceptMotion(210, token_a, 8) == MotionResult::Order);
  assert(lease.acceptMotion(310, token_a, 7) == MotionResult::Order);
  assert(lease.acceptMotion(410, token_b, 9) == MotionResult::Session);
  assert(!lease.expired(609));
  assert(lease.expired(610));
  assert(lease.poll(610));
  assert(lease.acceptMotion(610, token_a, 9) == MotionResult::Session);
  assert(!lease.armed());

  arm(lease, 700, request_b, token_b);
  assert(lease.acceptMotion(701, token_b, UINT32_MAX) == MotionResult::Accepted);
  assert(lease.acceptMotion(702, token_b, UINT32_MAX) == MotionResult::Order);
  assert(lease.acceptMotion(703, token_b, 1) == MotionResult::Order);
  assert(lease.expired(1201));

  lease.disarm();
  arm(lease, UINT32_MAX - 200, request_a, token_a);
  assert(!lease.expired(298));
  assert(lease.expired(299));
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

  testInvalidatedSessions();
  testChallengeDeadlineAndOneUse();
  testOrderingAndWatchdog();

  const auto drive = parse("drive aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 4294967295 -255 +255\r\n");
  assert(drive.kind == Kind::Motion && drive.token == token_a && drive.sequence == UINT32_MAX);
  assert(drive.values[0] == -255 && drive.values[1] == 255);
  assert(parse("ARM? 00000000000000000000000000000001").kind == Kind::Challenge);
  assert(parse("ARM 00000000000000000000000000000001 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").kind == Kind::Arm);
  assert(parse("STOP").kind == Kind::Stop);
  assert(parse("S").kind == Kind::Stop);
  assert(parse("PING").kind == Kind::Other);
  assert(parse("IMU ON").kind == Kind::Other);
  assert(parse("ARM").kind == Kind::Invalid);
  assert(parse("DRIVE 30 30").kind == Kind::Invalid);
  assert(parse("F").kind != Kind::Motion);
  assert(parse("SPEEDLR 30 30").kind != Kind::Motion);
  assert(parse("DRIVE AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 0 1 1").kind == Kind::Invalid);
  assert(parse("DRIVE AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 4294967296 1 1").kind == Kind::Invalid);
  assert(parse("DRIVE AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 1 -256 1").kind == Kind::Invalid);
  assert(parse("DRIVE AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 1 1 1 extra").kind == Kind::Invalid);
  assert(parse("DRIVE AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 1 1\n1").kind == Kind::Invalid);
  assert(parse("DRIVE AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA 1 1\0 1").kind == Kind::Invalid);
  assert(parse("ARM? 123").kind == Kind::Invalid);
  assert(parse("ARM? AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAG").kind == Kind::Invalid);
  char oversized[128] = {};
  assert(control::parse(oversized, sizeof(oversized)).kind == Kind::Invalid);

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
