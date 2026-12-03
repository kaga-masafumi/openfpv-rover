#!/usr/bin/env python3
"""
Wi-Fi channel analyzer for the FPV smart car ground station.

Given a Wi-Fi interface, the tool gathers survey/scan data via `iw` and scores
channels 1 / 6 / 11. It is designed for both CLI use and importing from the
GUI launcher.
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
from typing import Dict, Tuple


CANDIDATE_CHANNELS: Tuple[int, ...] = (1, 6, 11)


class ChannelSelectionError(RuntimeError):
    """Raised when the channel scanning workflow fails."""


def freq_to_channel(freq: int) -> int | None:
    """Convert frequency in MHz to a 2.4GHz channel number."""
    if freq == 2484:
        return 14
    if 2412 <= freq <= 2472:
        channel = int(round((freq - 2407) / 5))
        if 1 <= channel <= 13 and 2407 + channel * 5 == freq:
            return channel
    return None


def run_iw_command(args: list[str]) -> str:
    """Run an iw command and return stdout, raising ChannelSelectionError on failure."""
    try:
        proc = subprocess.run(args, capture_output=True, text=True, check=True)
    except FileNotFoundError as exc:  # pragma: no cover - external dependency
        raise ChannelSelectionError("iw コマンドが見つかりません。") from exc
    except subprocess.CalledProcessError as exc:  # pragma: no cover - external dependency
        stderr = exc.stderr.strip() if exc.stderr else ""
        raise ChannelSelectionError(f"コマンド実行に失敗しました: {' '.join(args)} ({stderr})") from exc
    return proc.stdout


def _should_ignore_survey_error(exc: ChannelSelectionError) -> bool:
    """Detect drivers that do not support survey dump and allow fallback logic."""
    message = str(exc)
    if "survey" not in message:
        return False
    return any(keyword in message for keyword in ("Operation not supported", "Operation not permitted"))


def parse_survey_dump(text: str) -> dict[int, dict[str, float]]:
    """Parse `iw dev IFACE survey dump` output."""
    stats: dict[int, dict[str, float]] = {}
    current_channel: int | None = None

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("frequency:"):
            freq_val = line.split(":", 1)[1].strip().split()[0]
            try:
                freq = int(freq_val)
            except ValueError:
                current_channel = None
                continue
            channel = freq_to_channel(freq)
            current_channel = channel
            if channel in CANDIDATE_CHANNELS:
                stats.setdefault(channel, {"noise": math.nan, "active": 0.0, "busy": 0.0})
            continue
        if current_channel not in CANDIDATE_CHANNELS:
            continue
        if line.startswith("noise:"):
            value = line.split(":", 1)[1].strip().split()[0]
            try:
                stats[current_channel]["noise"] = float(value)
            except ValueError:
                pass
            continue
        if line.startswith("channel active time:"):
            value = line.split(":", 1)[1].strip().split()[0]
            try:
                stats[current_channel]["active"] = max(
                    stats[current_channel]["active"], float(value)
                )
            except ValueError:
                pass
            continue
        if line.startswith("channel busy time:"):
            value = line.split(":", 1)[1].strip().split()[0]
            try:
                stats[current_channel]["busy"] = max(stats[current_channel]["busy"], float(value))
            except ValueError:
                pass

    result: dict[int, dict[str, float]] = {}
    for channel, raw in stats.items():
        active = raw.get("active", 0.0)
        busy = raw.get("busy", 0.0)
        if active <= 0:
            busy_ratio = 1.0
        else:
            busy_ratio = busy / active if active else 1.0
            busy_ratio = min(max(busy_ratio, 0.0), 1.0)
        noise = raw.get("noise")
        if noise is None or math.isnan(noise):
            noise_val = math.nan
        else:
            noise_val = noise
        result[channel] = {"busy_ratio": busy_ratio, "noise": noise_val}
    return result


def parse_scan(text: str) -> dict[int, dict[str, int]]:
    """Parse `iw dev IFACE scan` output."""
    stats: dict[int, dict[str, int]] = {}
    current_channel: int | None = None

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("BSS "):
            current_channel = None
            continue
        if line.startswith("freq:"):
            freq_val = line.split(":", 1)[1].strip().split()[0]
            try:
                freq = int(freq_val)
            except ValueError:
                current_channel = None
                continue
            channel = freq_to_channel(freq)
            current_channel = channel if channel in CANDIDATE_CHANNELS else None
            if current_channel is not None:
                stats.setdefault(current_channel, {"ap_count": 0, "strong_count": 0})
                stats[current_channel]["ap_count"] += 1
            continue
        if current_channel is None:
            continue
        if line.startswith("signal:"):
            value = line.split(":", 1)[1].strip().split()[0]
            try:
                signal = float(value)
            except ValueError:
                continue
            if signal > -60.0:
                stats[current_channel]["strong_count"] += 1

    return stats


def noise_penalty(noise_dbm: float | None) -> float:
    """Convert noise floor (dBm) into a positive score penalty."""
    if noise_dbm is None or math.isnan(noise_dbm):
        return 1.0
    return max(0.0, (noise_dbm + 95.0) / 5.0)


def normalize_scores(scores: Dict[int, float]) -> dict[int, float]:
    if not scores:
        return {}
    min_score = min(scores.values())
    max_score = max(scores.values())
    if math.isclose(min_score, max_score):
        return {ch: 0.0 for ch in scores}
    span = max_score - min_score
    return {ch: (score - min_score) / span for ch, score in scores.items()}


def auto_select_channel(iface: str) -> dict:
    warnings: list[str] = []
    try:
        survey_output = run_iw_command(["iw", "dev", iface, "survey", "dump"])
    except ChannelSelectionError as exc:
        if _should_ignore_survey_error(exc):
            warnings.append(
                "iw survey dump がサポートされていないため busy ratio を既定値で処理します。詳細: "
                f"{exc}"
            )
            survey_stats = {}
        else:
            raise
    else:
        survey_stats = parse_survey_dump(survey_output)
    scan_output = run_iw_command(["iw", "dev", iface, "scan"])
    scan_stats = parse_scan(scan_output)

    score_table: dict[int, dict[str, float | int]] = {}
    scores: dict[int, float] = {}
    for ch in CANDIDATE_CHANNELS:
        busy_ratio = survey_stats.get(ch, {}).get("busy_ratio", 1.0)
        channel_noise = survey_stats.get(ch, {}).get("noise")
        ap_count = int(scan_stats.get(ch, {}).get("ap_count", 0))
        strong_count = int(scan_stats.get(ch, {}).get("strong_count", 0))
        score = busy_ratio * 3.0 + strong_count * 5.0 + ap_count * 2.0 + noise_penalty(channel_noise)
        if ch in (1, 11):
            score -= 0.1
        scores[ch] = score
        score_table[ch] = {
            "score": round(score, 4),
            "busy_ratio": round(busy_ratio, 4),
            "ap_count": ap_count,
            "strong_count": strong_count,
            "noise": None if channel_noise is None or math.isnan(channel_noise) else int(round(channel_noise)),
        }

    best_channel = min(scores, key=scores.get)
    normalized = {ch: round(val, 4) for ch, val in normalize_scores(scores).items()}

    return {
        "best_channel": best_channel,
        "score_table": score_table,
        "normalized_scores": normalized,
        "warnings": warnings,
    }


def render_human_readable(result: dict) -> str:
    lines = [f"最適チャネル: {result['best_channel']}"]
    lines.append("")
    lines.append("チャネル別スコア:")
    for ch in CANDIDATE_CHANNELS:
        entry = result["score_table"][ch]
        busy_pct = entry["busy_ratio"] * 100.0
        noise = entry["noise"]
        noise_text = f"{noise} dBm" if noise is not None else "N/A"
        lines.append(
            f"  Ch{ch:<2}: score={entry['score']:.2f} busy={busy_pct:.1f}% "
            f"AP={entry['ap_count']} strong={entry['strong_count']} noise={noise_text} "
            f"heat={result['normalized_scores'].get(ch, 0.0):.2f}"
        )
    warnings = result.get("warnings") or []
    if warnings:
        lines.append("")
        lines.append("警告:")
        for msg in warnings:
            lines.append(f"  - {msg}")
    return "\n".join(lines)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="FPV 用 Wi-Fi 自動チャネル選択")
    parser.add_argument("--iface", required=True, help="調査する Wi-Fi インターフェース")
    parser.add_argument("--json", action="store_true", help="JSON 形式で出力")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        result = auto_select_channel(args.iface)
    except ChannelSelectionError as exc:
        print(f"[ERROR] {exc}")
        return 1
    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    else:
        print(render_human_readable(result))
    return 0


if __name__ == "__main__":  # pragma: no cover - CLI entrypoint
    raise SystemExit(main())
