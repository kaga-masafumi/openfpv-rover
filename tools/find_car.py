#!/usr/bin/env python3
"""Discover the smart car's IP address by broadcasting UDP PING packets on Linux."""

from __future__ import annotations

import argparse
import ipaddress
import socket
import subprocess
import sys
import time
from dataclasses import dataclass
from typing import Iterable


DEFAULT_PORT = 8888
DEFAULT_TIMEOUT = 2.0
DEFAULT_ATTEMPTS = 2


@dataclass
class NetworkCandidate:
    iface: str
    network: ipaddress.IPv4Network


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help="UDP control port exposed by the smart car",
    )
    parser.add_argument(
        "--timeout",
        type=float,
        default=DEFAULT_TIMEOUT,
        help="Total wait time for replies per attempt (seconds)",
    )
    parser.add_argument(
        "--attempts",
        type=int,
        default=DEFAULT_ATTEMPTS,
        help="Broadcast attempts per network",
    )
    parser.add_argument(
        "--iface",
        action="append",
        metavar="IFACE",
        help="Limit discovery to specific interfaces (repeatable)",
    )
    parser.add_argument(
        "--network",
        action="append",
        metavar="CIDR",
        help="Override detected subnets (e.g. 10.42.0.0/24). Can be repeated.",
    )
    parser.add_argument(
        "--sweep",
        action="store_true",
        help="Fallback to sending unicast probes to every host in the subnet (slower).",
    )
    return parser.parse_args()


def gather_networks(args: argparse.Namespace) -> list[NetworkCandidate]:
    if args.network:
        networks: list[NetworkCandidate] = []
        for raw in args.network:
            try:
                net = ipaddress.ip_network(raw, strict=False)
            except ValueError as exc:
                print(f"invalid --network {raw!r}: {exc}", file=sys.stderr)
                continue
            if net.num_addresses < 2:
                continue
            networks.append(NetworkCandidate(iface=f"manual({raw})", network=net))
        return networks

    cmd = ["ip", "-o", "-4", "addr", "show", "up", "scope", "global"]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    except FileNotFoundError:
        print("error: 'ip' command not found. Install iproute2 or specify --network.", file=sys.stderr)
        return []
    except subprocess.CalledProcessError as exc:
        print(f"error: failed to run {' '.join(cmd)}: {exc.stderr.strip()}", file=sys.stderr)
        return []

    networks: list[NetworkCandidate] = []
    for line in proc.stdout.splitlines():
        parts = line.split()
        if len(parts) < 4 or parts[2] != "inet":
            continue
        iface = parts[1]
        if iface.endswith(":"):
            iface = iface[:-1]
        if args.iface and iface not in args.iface:
            continue
        cidr = parts[3]
        try:
            iface_addr = ipaddress.ip_interface(cidr)
        except ValueError:
            continue
        network = iface_addr.network
        if network.num_addresses < 2:
            continue
        networks.append(NetworkCandidate(iface=iface, network=network))
    return networks


def iter_targets(network: ipaddress.IPv4Network, sweep: bool) -> Iterable[str]:
    if sweep:
        for host in network.hosts():
            yield str(host)
    else:
        yield str(network.broadcast_address)


def discover(
    networks: list[NetworkCandidate],
    port: int,
    timeout: float,
    attempts: int,
    sweep: bool,
) -> dict[str, str]:
    if not networks:
        return {}

    results: dict[str, str] = {}
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        sock.bind(("0.0.0.0", 0))

        payload = b"PING"
        for attempt in range(attempts):
            for candidate in networks:
                for target in iter_targets(candidate.network, sweep):
                    try:
                        sock.sendto(payload, (target, port))
                    except OSError as exc:
                        print(f"[warn] sendto {target}:{port} failed: {exc}", file=sys.stderr)
                        continue

            deadline = time.monotonic() + timeout
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                sock.settimeout(remaining)
                try:
                    data, remote = sock.recvfrom(256)
                except socket.timeout:
                    break
                except OSError as exc:
                    print(f"[warn] recvfrom failed: {exc}", file=sys.stderr)
                    break
                message = data.decode(errors="replace").strip()
                results[remote[0]] = message or "<empty>"
            if results:
                break
    return results


def main() -> int:
    args = parse_args()
    networks = gather_networks(args)
    if not networks:
        print("No IPv4 networks detected. Specify --network or bring an interface up.", file=sys.stderr)
        return 2

    print("Scanning networks:", flush=True)
    for candidate in networks:
        mode = "hosts sweep" if args.sweep else "broadcast"
        print(f"  - {candidate.iface}: {candidate.network} ({mode})")
    sys.stdout.flush()

    results = discover(networks, port=args.port, timeout=args.timeout, attempts=args.attempts, sweep=args.sweep)
    if not results:
        print("No smart car replied to PING, IP remains unknown.", file=sys.stderr)
        return 1

    print("\nDiscovered smart car candidates:")
    for ip, reply in sorted(results.items()):
        print(f"  {ip:<15} reply={reply!r}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
