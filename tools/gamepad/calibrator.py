from __future__ import annotations

import time
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import tkinter as tk
from tkinter import messagebox, simpledialog

from .config import DEFAULT_CONFIG_PATH, load_mapping, save_mapping
from .reader import GamepadReader

AXIS_THRESHOLD = 0.3


def calibrate_gamepad(
    master: tk.Misc | None = None,
    config_path: Path = DEFAULT_CONFIG_PATH,
    initial_mapping: Optional[Dict[str, Any]] = None,
    joystick_index: int = 0,
) -> Dict[str, Any]:
    """
    Run a synchronous calibration flow for axes/buttons and persist the result.
    """
    mapping = initial_mapping or load_mapping(config_path) or {}
    window = tk.Toplevel(master) if master else tk.Tk()
    window.title("ゲームパッドキャリブレーション")
    window.geometry("420x280")
    window.grab_set()
    window.attributes("-topmost", True)

    status_var = tk.StringVar(window, value="スティックを動かす/ボタンを押して設定します。")
    tk.Label(window, textvariable=status_var, wraplength=380, justify="left").pack(pady=(10, 4))
    tk.Label(
        window,
        text="倒す/押す入力を検出して軸・ボタンを登録します。",
        wraplength=380,
        justify="left",
        foreground="#444444",
    ).pack(pady=(0, 8))
    window.update_idletasks()

    reader = GamepadReader(joystick_index)

    try:
        throttle_axis, throttle_invert = _wait_for_axis(
            window,
            reader,
            status_var,
            prompt="スロットルを前（前進）に倒してください。",
            pos_label="前",
            neg_label="後ろ",
        )
        throttle_deadzone = _ask_deadzone(
            window,
            "スロットル軸のデッドゾーン (0-1)",
            mapping.get("axes", {}).get("throttle", {}).get("deadzone", 0.1),
        )

        steer_axis, steer_invert = _wait_for_axis(
            window,
            reader,
            status_var,
            prompt="ステアリングを右に倒してください。",
            pos_label="右",
            neg_label="左",
        )
        steer_deadzone = _ask_deadzone(
            window,
            "ステアリング軸のデッドゾーン (0-1)",
            mapping.get("axes", {}).get("steering", {}).get("deadzone", 0.1),
        )

        stop_button = _wait_for_button(window, reader, status_var, "STOP ボタンを押してください。")
        boost_button = _maybe_capture_boost(
            window,
            reader,
            status_var,
            mapping.get("buttons", {}).get("boost"),
        )

        result = {
            "axes": {
                "throttle": {"axis": throttle_axis, "invert": throttle_invert, "deadzone": throttle_deadzone},
                "steering": {"axis": steer_axis, "invert": steer_invert, "deadzone": steer_deadzone},
            },
            "buttons": {"stop": stop_button, "boost": boost_button} if boost_button is not None else {"stop": stop_button},
        }
        save_mapping(result, config_path)
        status_var.set(f"保存しました: {config_path}")
        window.update_idletasks()
        time.sleep(0.4)
        return result
    finally:
        reader.close()
        try:
            window.grab_release()
        except Exception:
            pass
        try:
            window.destroy()
        except Exception:
            pass


def _wait_for_axis(
    window: tk.Misc,
    reader: GamepadReader,
    status_var: tk.StringVar,
    prompt: str,
    pos_label: str,
    neg_label: str,
    threshold: float = AXIS_THRESHOLD,
) -> Tuple[int, bool]:
    status_var.set(prompt)
    window.update_idletasks()
    baseline = reader.poll()["axes"]
    if not baseline:
        raise RuntimeError("軸が検出できませんでした。")

    while window.winfo_exists():
        window.update()
        axes = reader.poll()["axes"]
        deltas = [abs(val - baseline[idx]) for idx, val in enumerate(axes)]
        if not deltas:
            time.sleep(0.05)
            continue
        target_idx = int(max(range(len(deltas)), key=lambda i: deltas[i]))
        if deltas[target_idx] >= threshold:
            delta = axes[target_idx] - baseline[target_idx]
            invert = delta < 0
            orientation = f"{pos_label}={'-' if invert else '+'} / {neg_label}={ '+' if invert else '-'}"
            status_var.set(f"検出: axis {target_idx} ({orientation})")
            window.update_idletasks()
            time.sleep(0.25)
            return target_idx, invert
        time.sleep(0.05)

    raise RuntimeError("キャリブレーションがキャンセルされました。")


def _wait_for_button(
    window: tk.Misc,
    reader: GamepadReader,
    status_var: tk.StringVar,
    prompt: str,
) -> int:
    status_var.set(prompt)
    window.update_idletasks()
    prev = reader.poll()["buttons"]
    while window.winfo_exists():
        window.update()
        current = reader.poll()["buttons"]
        for idx, val in enumerate(current):
            prev_val = prev[idx] if idx < len(prev) else 0
            if not prev_val and val:
                status_var.set(f"検出: button {idx}")
                window.update_idletasks()
                time.sleep(0.25)
                return idx
        prev = current
        time.sleep(0.05)

    raise RuntimeError("キャリブレーションがキャンセルされました。")


def _maybe_capture_boost(
    window: tk.Misc,
    reader: GamepadReader,
    status_var: tk.StringVar,
    previous_value: Optional[int],
) -> Optional[int]:
    if not messagebox.askyesno(
        "BOOST ボタン",
        "BOOST ボタンを設定しますか？（不要なら「いいえ」でスキップ）",
        parent=window,
    ):
        return previous_value
    return _wait_for_button(window, reader, status_var, "BOOST ボタンを押してください。")


def _ask_deadzone(window: tk.Misc, prompt: str, default: float) -> float:
    while True:
        value = simpledialog.askfloat(
            "デッドゾーン",
            f"{prompt}\n(例: 0.05〜0.20)",
            parent=window,
            initialvalue=float(default),
            minvalue=0.0,
            maxvalue=1.0,
        )
        if value is None:
            return float(default)
        if 0.0 <= value <= 1.0:
            return float(value)
