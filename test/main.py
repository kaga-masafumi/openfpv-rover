#!/usr/bin/env python3
"""Send diagnostic commands or run an explicitly armed bench drive."""

import argparse
from pathlib import Path
import sys

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tools.api.rover_control import DriveSession, RoverControlError, send_command


DIAGNOSTICS = {"PING", "IMU", "IMU ON", "IMU OFF", "HH ON", "HH OFF",
               "HEADING ON", "HEADING OFF"}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("freeform", nargs="*", help="Diagnostic commands such as PING or IMU.")
    parser.add_argument("--host", required=True, help="Rover control IP or hostname")
    parser.add_argument("--port", type=int, default=8888, help="Target UDP port")
    parser.add_argument("--speed", type=int, default=35, help="PWM magnitude for the preset actions")
    parser.add_argument("--arm", action="store_true", help="Explicitly consent to the requested bench drive")
    parser.add_argument("--stop", action="store_true", help="Send STOP")
    parser.add_argument("--wait-reply", action="store_true", help="Wait for diagnostic responses")
    motion = parser.add_mutually_exclusive_group()
    motion.add_argument("--forward", action="store_true")
    motion.add_argument("--backward", action="store_true")
    motion.add_argument("--left", action="store_true")
    motion.add_argument("--right", action="store_true")
    motion.add_argument("--drive", nargs=2, type=int, metavar=("L", "R"),
                        help="Signed PWM for each motor (-255..255)")
    args = parser.parse_args()
    speed = args.speed
    pwm = args.drive
    if args.forward:
        pwm = (speed, speed)
    elif args.backward:
        pwm = (-speed, -speed)
    elif args.left:
        pwm = (-speed, speed)
    elif args.right:
        pwm = (speed, -speed)
    if args.stop and (args.arm or pwm is not None or args.freeform):
        parser.error("--stop is a standalone request; a bench drive sends STOP on exit")
    if any(command.strip().upper() not in DIAGNOSTICS for command in args.freeform):
        parser.error("Only diagnostics are accepted as positional commands. Use --arm or --stop for control.")
    if args.arm != (pwm is not None):
        parser.error("A bench drive requires --arm and one motion option")
    if not 0 <= speed <= 255 or (pwm is not None and any(abs(p) > 255 for p in pwm)):
        parser.error("PWM is out of range")
    if not args.arm and not args.freeform and not args.stop:
        parser.error("Specify a diagnostic command, --stop, or an explicitly armed bench drive")
    args.pwm = pwm
    return args


def main() -> int:
    args = parse_args()
    try:
        for command in (["STOP"] if args.stop else []) + args.freeform:
            result = send_command(command, host=args.host, port=args.port,
                                  expect_reply=args.wait_reply or args.stop)
            print(result["response"] or result["sent"])
            if not result["ok"]:
                return 1
        if args.arm:
            with DriveSession(host=args.host, port=args.port) as session:
                session.arm()
                session.drive(*args.pwm)
                print("Drive accepted. Sending STOP on exit.")
    except (OSError, ValueError, RoverControlError) as exc:
        print(f"! {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
