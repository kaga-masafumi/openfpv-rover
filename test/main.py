#!/usr/bin/env python3
"""Small helper to send UDP commands to the ESP32 smart car controller."""

import argparse
import socket
import sys
from typing import Iterable


DEFAULT_PORT = 8888
SOCKET_TIMEOUT = 1.5  # seconds


def send_commands(commands: Iterable[str], host: str, port: int, wait_reply: bool) -> bool:
    """Send one or more textual commands over UDP."""
    addr = (host, port)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.settimeout(SOCKET_TIMEOUT if wait_reply else 0)
        sock.connect(addr)
        for command in commands:
            payload = command.strip().encode("ascii")
            print(f"> {command}")
            sock.send(payload)
            if wait_reply:
                try:
                    response = sock.recv(128).decode(errors="replace").strip()
                    print(f"< {host}:{port} {response}")
                    if response.startswith("ERR "):
                        return False
                except socket.timeout:
                    print("! no reply (timeout)", file=sys.stderr)
                    return False
    return True


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "freeform",
        nargs="*",
        help="Raw command(s) to send (e.g. SPEED 200 F STOP). "
             "If omitted, use one of the action flags below.",
    )
    parser.add_argument("--host", required=True, help="Rover control IP or hostname")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help="Target UDP port (default: %(default)s)")
    parser.add_argument("--speed", type=int, default=200, help="Speed value for the preset actions.")
    parser.add_argument("--forward", action="store_true", help="Send SPEED <speed> followed by FORWARD.")
    parser.add_argument("--backward", action="store_true", help="Send SPEED <speed> followed by BACKWARD.")
    parser.add_argument("--left", action="store_true", help="Send SPEED <speed> followed by LEFT.")
    parser.add_argument("--right", action="store_true", help="Send SPEED <speed> followed by RIGHT.")
    parser.add_argument("--arm", action="store_true", help="Explicitly arm before sending commands.")
    parser.add_argument("--stop", action="store_true", help="Send STOP.")
    parser.add_argument("--drive", nargs=2, type=int, metavar=("L", "R"),
                        help="Send DRIVE <L> <R> with signed speeds (-255..255).")
    parser.add_argument("--wait-reply", action="store_true", help="Wait briefly for a UDP reply.")
    return parser.parse_args()


def collect_commands(args: argparse.Namespace) -> list[str]:
    commands: list[str] = ["ARM"] if args.arm else []
    if args.freeform:
        commands.extend(args.freeform)

    if args.forward:
        commands.extend([f"SPEED {args.speed}", "FORWARD"])
    if args.backward:
        commands.extend([f"SPEED {args.speed}", "BACKWARD"])
    if args.left:
        commands.extend([f"SPEED {args.speed}", "LEFT"])
    if args.right:
        commands.extend([f"SPEED {args.speed}", "RIGHT"])
    if args.stop:
        commands.append("STOP")
    if args.drive:
        l, r = args.drive
        commands.append(f"DRIVE {l} {r}")

    return commands


def main() -> int:
    args = parse_args()
    commands = collect_commands(args)

    if not commands:
        print("No commands specified. Use --help for usage details.", file=sys.stderr)
        return 1

    try:
        success = send_commands(commands, host=args.host, port=args.port,
                                wait_reply=args.wait_reply or args.arm)
    except (OSError, ValueError) as exc:
        print(f"! {exc}", file=sys.stderr)
        return 1
    return 0 if success else 1


if __name__ == "__main__":
    raise SystemExit(main())
