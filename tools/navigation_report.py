#!/usr/bin/env python3
"""Offline summaries of private OpenFPV navigation logs. No uploads or map services."""
import argparse
import csv
import json
import math
import statistics
from collections import defaultdict
from pathlib import Path


def load(path):
    with path.open(encoding="utf-8") as stream:
        for line, text in enumerate(stream, 1):
            try:
                row = json.loads(text)
                if not {"boot", "seq", "rover_ms", "gps", "pwm"} <= row.keys():
                    raise ValueError
            except (ValueError, AttributeError) as exc:
                raise ValueError(f"invalid JSONL sample on line {line}") from exc
            yield row


def report(rows, *, stationary=False, calibrate=False, track=None):
    epochs = {}
    fixes = []
    groups = defaultdict(list)
    seen = set()
    first, last = {}, {}
    for row in rows:
        boot = row["boot"]
        gps = row["gps"]
        if gps["update_ms"] is not None:
            stamp = (boot, gps["update_ms"])
            if stamp not in epochs:
                epochs[stamp] = row["pvt_count"]
                first.setdefault(boot, (stamp[1], row["pvt_count"]))
                last[boot] = (stamp[1], row["pvt_count"])
                if gps["fix_valid"] and None not in (gps["lat_deg"], gps["lon_deg"]):
                    fixes.append((boot, stamp[1], gps))
        mag = row["mag_raw"]
        key = (boot, row["mag_ms"])
        if mag is not None and key not in seen:
            seen.add(key)
            groups[tuple(row["pwm"])].append(mag)
    elapsed = sum(last[b][0] - start for b, (start, n) in first.items())
    count = sum(last[b][1] - n for b, (start, n) in first.items())
    summary = {
        "unique_pvt_received": len(epochs), "valid_positions": len(fixes),
        "pvt_hz_rover": count * 1000 / elapsed if elapsed > 0 and count >= 0 else None,
        "stationary": None, "mag_by_pwm": [],
    }
    if track is not None:
        with track.open("x", newline="", encoding="utf-8") as output:
            writer = csv.writer(output)
            fields = ["utc", "itow_ms", "lat_deg", "lon_deg", "msl_m", "speed_mps",
                      "course_deg", "horizontal_accuracy_m", "vertical_accuracy_m"]
            writer.writerow(["boot", "update_ms", *fields])
            for boot, ms, gps in fixes:
                writer.writerow([boot, ms, *(gps[k] for k in fields)])
    if stationary and len(fixes) >= 2:
        coords = [(f["lat_deg"], f["lon_deg"]) for _, _, f in fixes]
        lat = statistics.mean(x for x, _ in coords)
        lon = statistics.mean(y for _, y in coords)
        r = sorted(111195 * math.hypot(x-lat, (y-lon)*math.cos(math.radians(lat))) for x, y in coords)
        summary["stationary"] = {"rms_m": math.sqrt(statistics.mean(v*v for v in r)),
                                 "p95_m": r[math.ceil(.95*len(r))-1], "max_m": max(r)}
    means = {k: [statistics.mean(axis) for axis in zip(*v)] for k, v in groups.items()}
    for pwm, points in sorted(groups.items()):
        delta = None if (0, 0) not in means else math.dist(means[pwm], means[0, 0])
        summary["mag_by_pwm"].append({"pwm": pwm, "n": len(points), "mean_xyz": means[pwm],
                                      "delta_from_zero_counts": delta})
    if calibrate:
        points = groups.get((0, 0), [])
        if len(points) < 50:
            raise ValueError("need at least 50 valid samples with both PWM commands zero")
        x, y, _ = zip(*points)
        bx, by = (max(x)+min(x))/2, (max(y)+min(y))/2
        rx, ry = (max(x)-min(x))/2, (max(y)-min(y))/2
        if min(rx, ry) == 0:
            raise ValueError("both axes must vary")
        sectors = {int((math.atan2((j-by)/ry, (i-bx)/rx) + math.pi)*6/math.pi) % 12
                   for i, j in zip(x, y)}
        if len(sectors) != 12:
            raise ValueError("incomplete turn: repeat a full level rotation")
        summary["candidate_calibration"] = [bx, by, 1, rx/ry]
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log", type=Path)
    parser.add_argument("--stationary", action="store_true", help="scatter about the mean of a stationary run")
    parser.add_argument("--track", type=Path, help="write new private CSV of valid fixes")
    parser.add_argument("--calibrate", action="store_true", help="estimate XY correction from a separate full rotation")
    args = parser.parse_args()
    result = report(load(args.log), stationary=args.stationary, calibrate=args.calibrate, track=args.track)
    print(json.dumps(result, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
