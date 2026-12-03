#!/usr/bin/env python3
from __future__ import annotations

import argparse
import math
from dataclasses import dataclass

import pandas as pd


def q(series: pd.Series, p: float) -> float:
    s = pd.to_numeric(series, errors="coerce").dropna()
    if len(s) == 0:
        return float("nan")
    return float(s.quantile(p, interpolation="linear"))


def spike_runs(is_spike: pd.Series) -> tuple[int, int, int]:
    """(spike_count, run_count, max_run_len)"""
    arr = is_spike.fillna(False).astype(bool).to_list()
    spike_count = int(sum(arr))
    run_count = 0
    max_run = 0
    cur = 0
    for v in arr:
        if v:
            cur += 1
            max_run = max(max_run, cur)
        else:
            if cur > 0:
                run_count += 1
            cur = 0
    if cur > 0:
        run_count += 1
    return spike_count, run_count, max_run


def safe_corr(a: pd.Series, b: pd.Series) -> float:
    aa = pd.to_numeric(a, errors="coerce")
    bb = pd.to_numeric(b, errors="coerce")
    df = pd.concat([aa, bb], axis=1).dropna()
    if len(df) < 3:
        return float("nan")
    return float(df.corr().iloc[0, 1])


def summarize(csv_path: str, label: str, spike_thr_ms: float) -> None:
    df = pd.read_csv(csv_path)

    # 列名（ご提示のヘッダと一致）
    cols = [
        "frame_id",
        "capture_ts_ms",
        "jpeg_size_bytes",
        "send_time_ms",
        "encode_time_ms",
        "send_ok",
        "rssi",
        "imu_roll",
        "imu_pitch",
        "imu_yaw",
        "rx_ts_ms",
        "delay_ms",
    ]
    for c in cols:
        if c not in df.columns:
            raise SystemExit(f"Missing column: {c}")
    if "lag_frames" not in df.columns and "queue_len" not in df.columns:
        raise SystemExit("Missing column: lag_frames or queue_len")
    if "lag_frames" not in df.columns and "queue_len" in df.columns:
        df["lag_frames"] = df["queue_len"]
    if "queue_len" not in df.columns and "lag_frames" in df.columns:
        df["queue_len"] = df["lag_frames"]

    # 型を揃える
    df["frame_id"] = pd.to_numeric(df["frame_id"], errors="coerce")
    df["send_ok"] = pd.to_numeric(df["send_ok"], errors="coerce")
    df["rx_ts_ms"] = pd.to_numeric(df["rx_ts_ms"], errors="coerce")
    df["delay_ms"] = pd.to_numeric(df["delay_ms"], errors="coerce")
    df["send_time_ms"] = pd.to_numeric(df["send_time_ms"], errors="coerce")
    df["encode_time_ms"] = pd.to_numeric(df["encode_time_ms"], errors="coerce")
    df["jpeg_size_bytes"] = pd.to_numeric(df["jpeg_size_bytes"], errors="coerce")
    df["lag_frames"] = pd.to_numeric(df["lag_frames"], errors="coerce")
    df["queue_len"] = pd.to_numeric(df["queue_len"], errors="coerce")
    df["rssi"] = pd.to_numeric(df["rssi"], errors="coerce")

    attempted = len(df)
    sent_ok = df["send_ok"].fillna(0).astype(int)
    sent_ok_count = int((sent_ok == 1).sum())

    received_mask = df["rx_ts_ms"].notna() & df["delay_ms"].notna()
    recv_count = int(received_mask.sum())

    # “受信できなかった”を drop として扱う（send_ok=0 も当然ここに含まれる想定）
    drop_count = attempted - recv_count
    drop_rate = drop_count / attempted if attempted > 0 else float("nan")

    d = df.loc[received_mask, "delay_ms"]
    s = df.loc[received_mask, "send_time_ms"]
    e = df.loc[received_mask, "encode_time_ms"]

    # スパイク統計（受信できたフレーム上で）
    is_spike = d > spike_thr_ms
    spike_count, run_count, max_run = spike_runs(is_spike)

    print("=" * 72)
    print(f"label: {label}")
    print(f"file : {csv_path}")
    print(f"attempted_frames : {attempted}")
    print(f"send_ok_count    : {sent_ok_count}  ({sent_ok_count/attempted:.3f})" if attempted else "send_ok_count: 0")
    print(f"received_frames  : {recv_count}  ({recv_count/attempted:.3f})" if attempted else "received_frames: 0")
    print(f"drop_count       : {drop_count}")
    print(f"drop_rate        : {drop_rate:.4f}")

    if recv_count == 0:
        print("No received frames (rx_ts_ms/delay_ms missing).")
        return

    print("\n[delay_ms]  (relative OK; percentiles unaffected)")
    print(f"p50: {q(d, 0.50):.2f}  p95: {q(d, 0.95):.2f}  p99: {q(d, 0.99):.2f}  max: {float(d.max()):.2f}")
    print(f"spike_thr_ms: {spike_thr_ms:.1f}  spikes: {spike_count}  runs: {run_count}  max_run: {max_run}")

    print("\n[send_time_ms]")
    print(f"p50: {q(s, 0.50):.2f}  p95: {q(s, 0.95):.2f}  p99: {q(s, 0.99):.2f}  max: {float(s.max()):.2f}")

    if e.notna().any():
        print("\n[encode_time_ms]")
        print(f"p50: {q(e, 0.50):.2f}  p95: {q(e, 0.95):.2f}  p99: {q(e, 0.99):.2f}  max: {float(e.max()):.2f}")

    # ざっくり相関（“犯人探し”の第一歩）
    corr_jpeg_delay = safe_corr(df.loc[received_mask, "jpeg_size_bytes"], d)
    corr_jpeg_send = safe_corr(df.loc[received_mask, "jpeg_size_bytes"], s)
    corr_rssi_delay = safe_corr(df.loc[received_mask, "rssi"], d)
    corr_rssi_send = safe_corr(df.loc[received_mask, "rssi"], s)
    corr_lag_delay = safe_corr(df.loc[received_mask, "lag_frames"], d)

    print("\n[quick correlations] (nan if insufficient samples)")
    print(f"corr(jpeg_size_bytes, delay_ms)     : {corr_jpeg_delay:.3f}")
    print(f"corr(jpeg_size_bytes, send_time_ms) : {corr_jpeg_send:.3f}")
    print(f"corr(rssi, delay_ms)                : {corr_rssi_delay:.3f}")
    print(f"corr(rssi, send_time_ms)            : {corr_rssi_send:.3f}")
    print(f"corr(lag_frames, delay_ms)          : {corr_lag_delay:.3f}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--csv", required=True, help="fpv_log_capture.py の出力CSV")
    ap.add_argument("--label", default="run", help="A/B識別ラベル（baseline/latest-only等）")
    ap.add_argument("--spike-thr", type=float, default=150.0, help="スパイク閾値(ms)")
    args = ap.parse_args()
    summarize(args.csv, args.label, args.spike_thr)


if __name__ == "__main__":
    main()
