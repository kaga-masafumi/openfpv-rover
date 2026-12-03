#!/usr/bin/env python3
"""
Desktop launcher for automating the smart car ground station workflow.

Features:
* Start/stop the NetworkManager hotspot using the same parameters as tools/hotspot.sh.
* Discover smart car IPs by reusing the tools/find_car.py broadcaster.
* Launch tools/run.sh (fpv_gamepad_client.py) with the selected IP and optional extra args.
"""

from __future__ import annotations

import queue
import re
import socket
import shlex
import subprocess
import threading
import time
import traceback
import sys
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Callable, Iterable, Optional

import tkinter as tk
from tkinter import messagebox, ttk

from gamepad.calibrator import calibrate_gamepad
from gamepad.config import DEFAULT_CONFIG_PATH, load_mapping


TOOLS_DIR = Path(__file__).resolve().parent
RUN_SCRIPT = TOOLS_DIR / "run.sh"
LOG_DIR = TOOLS_DIR / "logs"
HOTSPOT_SCRIPT = TOOLS_DIR / "hotspot.sh"
HOTSPOT_DEFAULTS_FILE = TOOLS_DIR / "hotspot_defaults.env"
LAUNCHER_LOG_FILE = LOG_DIR / "ground_station.log"
CHANNEL_HEATMAP_CHANNELS = (1, 6, 11)

try:
    # Import lazily so the GUI can still run even if pygame/opencv deps are pending.
    import find_car
except Exception:  # pragma: no cover - graceful fallback when deps are missing
    find_car = None

try:
    from auto_channel_select import ChannelSelectionError, auto_select_channel
except Exception:  # pragma: no cover - optional dependency
    auto_select_channel = None

    class ChannelSelectionError(RuntimeError):
        pass


@dataclass
class HotspotDefaults:
    iface: str = ""
    ssid: str = ""
    password: str = ""


def load_hotspot_defaults(script_path: Path) -> HotspotDefaults:
    defaults = HotspotDefaults()
    _apply_hotspot_env(defaults)
    if defaults.iface and defaults.ssid and defaults.password:
        return defaults
    _apply_hotspot_script(defaults, script_path)
    return defaults


def _apply_hotspot_env(defaults: HotspotDefaults) -> None:
    if not HOTSPOT_DEFAULTS_FILE.exists():
        return
    try:
        lines = HOTSPOT_DEFAULTS_FILE.read_text(encoding="utf-8").splitlines()
    except OSError:
        return

    lookup = {"IFACE": "iface", "SSID": "ssid", "PASSWORD": "password"}
    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, raw_value = line.split("=", 1)
        key = key.strip()
        target = lookup.get(key)
        if not target or getattr(defaults, target):
            continue
        try:
            value_tokens = shlex.split(raw_value, posix=True)
        except ValueError:
            continue
        if not value_tokens:
            continue
        setattr(defaults, target, value_tokens[0])


def _apply_hotspot_script(defaults: HotspotDefaults, script_path: Path) -> None:
    if not script_path.exists():
        return
    try:
        lines: list[str] = []
        for raw_line in script_path.read_text().splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.endswith("\\"):
                lines.append(line[:-1].strip())
                continue
            lines.append(line)
            cmdline = " ".join(lines)
            tokens = shlex.split(cmdline)
            break
        else:
            return
    except OSError:
        return

    lookup = {"ifname": "iface", "ssid": "ssid", "password": "password"}
    for idx, token in enumerate(tokens):
        key = lookup.get(token)
        if not key or idx + 1 >= len(tokens):
            continue
        if getattr(defaults, key):
            continue
        setattr(defaults, key, tokens[idx + 1])


def list_wifi_interfaces() -> list[str]:
    cmd = ["nmcli", "-t", "-f", "DEVICE,TYPE,STATE", "device"]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, check=True)
    except (FileNotFoundError, subprocess.CalledProcessError):
        return []

    names: list[str] = []
    for line in proc.stdout.splitlines():
        parts = line.split(":")
        if len(parts) < 3:
            continue
        device, dev_type, state = parts[:3]
        if dev_type != "wifi":
            continue
        if state.lower() in {"unavailable", "unknown"}:
            continue
        names.append(device)
    return names


class LauncherApp:
    def __init__(self) -> None:
        self.root = tk.Tk()
        self.root.title("Smart Car Ground Station Launcher")
        self.root.minsize(640, 420)
        self.root.geometry("800x480")
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.root.report_callback_exception = self._handle_tk_exception
        LOG_DIR.mkdir(parents=True, exist_ok=True)

        defaults = load_hotspot_defaults(HOTSPOT_SCRIPT)
        self.hotspot_iface_var = tk.StringVar(value=defaults.iface)
        self.hotspot_ssid_var = tk.StringVar(value=defaults.ssid)
        self.hotspot_password_var = tk.StringVar(value=defaults.password)

        self.car_host_var = tk.StringVar(value="")
        self.extra_args_var = tk.StringVar(value="")
        self.use_hud_var = tk.BooleanVar(value=False)          # HUDのみ起動
        self.imu_telemetry_var = tk.BooleanVar(value=False)     # IMUテレメトリを IMU ON で起動
        self.heading_hold_var = tk.BooleanVar(value=False)      # ヘディングホールドを有効化
        self.sweep_var = tk.BooleanVar(value=False)
        # Auto-apply software long-range tweaks (regdomain/txpower/powersave off)
        self.auto_longrange_var = tk.BooleanVar(value=False)
        self.record_var = tk.BooleanVar(value=True)
        self.recording_active = False
        self.exp_label_var = tk.StringVar(value="baseline")
        self.exp_file_var = tk.StringVar(value="")
        self.exp_status_var = tk.StringVar(value="待機中")
        self.exp_capture_proc: subprocess.Popen[str] | None = None
        self.exp_capture_lock = threading.Lock()
        self.exp_log_path: Path | None = None
        self.exp_label_active: str | None = None
        self.exp_start_button: ttk.Button | None = None
        self.exp_stop_button: ttk.Button | None = None
        self.exp_label_entry: ttk.Entry | None = None
        self.exp_running = False
        self.exp_label_var.trace_add("write", lambda *_: self._update_experiment_path_hint())
        self.auto_channel_thread: threading.Thread | None = None
        self.auto_channel_running = False
        self.auto_channel_button: ttk.Button | None = None
        self.heatmap_rows: dict[int, dict[str, object]] = {}
        self.heatmap_styles: dict[str, str] = {}

        self.log_queue: queue.Queue[str] = queue.Queue()
        self._log_file_error_reported = False
        self.control_proc: subprocess.Popen[str] | None = None
        self.control_proc_lock = threading.Lock()
        self.scan_thread: threading.Thread | None = None

        self.gamepad_config_path = DEFAULT_CONFIG_PATH
        self.gamepad_mapping = load_mapping(self.gamepad_config_path) or {}
        axes_cfg = self.gamepad_mapping.get("axes", {}) if isinstance(self.gamepad_mapping, dict) else {}
        throttle_cfg = axes_cfg.get("throttle", {}) if isinstance(axes_cfg, dict) else {}
        steering_cfg = axes_cfg.get("steering", {}) if isinstance(axes_cfg, dict) else {}
        self.invert_throttle_var = tk.BooleanVar(value=bool(throttle_cfg.get("invert", False)))
        self.invert_steer_var = tk.BooleanVar(value=bool(steering_cfg.get("invert", False)))
        self.max_speed_var = tk.StringVar(value="200")
        self.steer_scale_var = tk.StringVar(value="1.0")
        self.command_rate_var = tk.StringVar(value="20")
        self.slow_factor_var = tk.StringVar(value="0.4")
        self.slow_button_var = tk.StringVar(value="")
        self.gamepad_status_var = tk.StringVar(value=self._format_gamepad_status())

        self._build_ui()
        self._drain_log_queue()
        threading.Thread(target=self._refresh_interfaces, daemon=True).start()
        self._update_record_indicator()
        self._update_experiment_path_hint()
        self._update_client_exec_label()
        self.hud_proc: subprocess.Popen[str] | None = None
        if self.gamepad_mapping:
            self._log(f"ゲームパッド設定を読み込み: {self.gamepad_config_path}")
        else:
            self._log("ゲームパッド設定が見つかりません。キャリブレーションを実行してください。")
        self._log(f"ログは {LAUNCHER_LOG_FILE} に保存されます。")

    @staticmethod
    def _is_process_running(proc: subprocess.Popen[str] | None) -> bool:
        return proc is not None and proc.poll() is None

    # ------------------------------------------------------------------ UI setup
    def _build_ui(self) -> None:
        pad = {"padx": 6, "pady": 4}
        style = ttk.Style(self.root)
        self.heatmap_styles = {
            "normal": "ChannelHeat.Horizontal.TProgressbar",
            "best": "ChannelHeatBest.Horizontal.TProgressbar",
        }
        style.configure(
            self.heatmap_styles["normal"],
            troughcolor="#f0f0f0",
            background="#bbbbbb",
        )
        style.configure(
            self.heatmap_styles["best"],
            troughcolor="#f0f0f0",
            background="#4caf50",
        )

        notebook = ttk.Notebook(self.root)
        notebook.grid(row=0, column=0, sticky="nsew")
        self.root.grid_columnconfigure(0, weight=1)
        self.root.grid_rowconfigure(0, weight=1)

        network_tab = ttk.Frame(notebook)
        gamepad_tab = ttk.Frame(notebook)
        rover_tab = ttk.Frame(notebook)
        experiment_tab = ttk.Frame(notebook)
        log_tab = ttk.Frame(notebook)
        notebook.add(network_tab, text="ネットワーク")
        notebook.add(gamepad_tab, text="ゲームパッド")
        notebook.add(rover_tab, text="ローバー設定")
        notebook.add(experiment_tab, text="実験")
        notebook.add(log_tab, text="ログ")

        network_tab.columnconfigure(0, weight=1)
        network_tab.columnconfigure(1, weight=1)
        network_tab.rowconfigure(2, weight=1)

        hotspot_frame = ttk.LabelFrame(network_tab, text="ホットスポット (NetworkManager)")
        hotspot_frame.grid(row=0, column=0, sticky="nsew", **pad)

        ttk.Label(hotspot_frame, text="Wi-Fi インターフェース").grid(row=0, column=0, sticky="w")
        self.iface_combo = ttk.Combobox(
            hotspot_frame,
            textvariable=self.hotspot_iface_var,
            width=25,
            state="readonly",
            values=[],
        )
        self.iface_combo.grid(row=1, column=0, sticky="we", pady=(0, 6))

        ttk.Label(hotspot_frame, text="SSID").grid(row=0, column=1, sticky="w")
        ttk.Entry(hotspot_frame, textvariable=self.hotspot_ssid_var, width=25).grid(
            row=1, column=1, sticky="we", pady=(0, 6)
        )

        ttk.Label(hotspot_frame, text="パスワード").grid(row=0, column=2, sticky="w")
        ttk.Entry(hotspot_frame, textvariable=self.hotspot_password_var, width=25, show="•").grid(
            row=1, column=2, sticky="we", pady=(0, 6)
        )

        ttk.Button(hotspot_frame, text="ホットスポット起動", command=self.start_hotspot).grid(
            row=2, column=0, sticky="we"
        )
        ttk.Button(hotspot_frame, text="ホットスポット停止", command=self.stop_hotspot).grid(
            row=2, column=1, sticky="we"
        )
        ttk.Button(hotspot_frame, text="インターフェース再取得", command=self.refresh_interfaces).grid(
            row=2, column=2, sticky="we"
        )
        ttk.Label(
            hotspot_frame,
            text="※ nmcli は root 権限が必要です。デスクトップユーザーの NetworkManager 権限を確認してください。",
            foreground="#555555",
            wraplength=320,
            justify="left",
        ).grid(row=3, column=0, columnspan=3, sticky="w", pady=(2, 0))

        # Long-range tuning helpers
        lr_frame = ttk.LabelFrame(network_tab, text="Wi-Fi 省電力の解除 (ソフトウェア)")
        lr_frame.grid(row=1, column=0, sticky="nsew", **pad)
        ttk.Checkbutton(
            lr_frame,
            text="起動時に自動適用 (推奨)",
            variable=self.auto_longrange_var,
        ).grid(row=0, column=0, sticky="w")
        ttk.Button(lr_frame, text="Wi-Fi 省電力の解除適用", command=self.apply_longrange).grid(
            row=0, column=1, sticky="we"
        )
        ttk.Button(lr_frame, text="チャネル状況チェック", command=self.check_channel).grid(
            row=0, column=2, sticky="we"
        )
        ttk.Button(lr_frame, text="電波強度チェック", command=self.check_signal_strength).grid(
            row=0, column=3, sticky="we"
        )

        # Fixed AP (2.4GHz/Ch1/20MHz) via profile
        ap_frame = ttk.LabelFrame(network_tab, text="固定AP: 2.4GHz / Ch.1 / 20MHz (fpv-ap)")
        ap_frame.grid(row=1, column=1, sticky="nsew", **pad)
        ttk.Button(ap_frame, text="APプロファイル作成/更新", command=self.create_fpvap).grid(
            row=0, column=0, sticky="we"
        )
        ttk.Button(ap_frame, text="fpv-ap 起動", command=self.start_fpvap).grid(
            row=0, column=1, sticky="we"
        )
        ttk.Button(ap_frame, text="fpv-ap 停止", command=self.stop_hotspot).grid(
            row=0, column=2, sticky="we"
        )
        self.auto_channel_button = ttk.Button(
            ap_frame,
            text="最適チャネルで FPV AP 起動",
            command=self.start_fpvap_auto_channel,
        )
        self.auto_channel_button.grid(row=1, column=0, columnspan=3, sticky="we", pady=(4, 0))

        discovery_frame = ttk.LabelFrame(network_tab, text="スマートカー探索 (tools/find_car.py)")
        discovery_frame.grid(row=0, column=1, sticky="nsew", **pad)

        ttk.Button(discovery_frame, text="ネットワークをスキャン", command=self.scan_for_cars).grid(
            row=0, column=0, sticky="w"
        )
        ttk.Checkbutton(
            discovery_frame,
            text="全ホストに順次送信（遅い）",
            variable=self.sweep_var,
        ).grid(row=0, column=1, sticky="w")
        ttk.Button(discovery_frame, text="リストの IP を適用", command=self.use_selected_ip).grid(
            row=0, column=2, sticky="e"
        )

        self.discovery_list = tk.Listbox(discovery_frame, height=4)
        self.discovery_list.grid(row=1, column=0, columnspan=3, sticky="nsew", pady=(6, 0))
        discovery_frame.grid_columnconfigure(0, weight=1)
        discovery_frame.grid_rowconfigure(1, weight=1)

        self.discovery_list.bind("<Double-Button-1>", lambda *_: self.use_selected_ip())

        heatmap_frame = ttk.LabelFrame(network_tab, text="チャネルヒートマップ")
        heatmap_frame.grid(row=2, column=0, columnspan=2, sticky="nsew", **pad)
        heatmap_frame.columnconfigure(1, weight=1)
        heatmap_frame.columnconfigure(3, weight=1)
        self.heatmap_rows = {}
        for idx, ch in enumerate(CHANNEL_HEATMAP_CHANNELS):
            channel_label = ttk.Label(heatmap_frame, text=f"Ch {ch}", width=6)
            channel_label.grid(row=idx, column=0, sticky="w")
            bar_var = tk.DoubleVar(value=0.0)
            bar = ttk.Progressbar(
                heatmap_frame,
                maximum=100,
                variable=bar_var,
                style=self.heatmap_styles["normal"],
            )
            bar.grid(row=idx, column=1, sticky="we", padx=(6, 6))
            score_label = ttk.Label(heatmap_frame, text="--", width=8)
            score_label.grid(row=idx, column=2, sticky="e")
            info_label = ttk.Label(
                heatmap_frame,
                text="busy -- / AP -- / noise --",
                anchor="w",
                width=32,
            )
            info_label.grid(row=idx, column=3, sticky="w")
            self.heatmap_rows[ch] = {
                "bar_var": bar_var,
                "bar": bar,
                "score": score_label,
                "info": info_label,
                "label": channel_label,
            }

        gamepad_tab.columnconfigure(0, weight=1)
        control_frame = ttk.LabelFrame(gamepad_tab, text="ゲームパッド (tools/run.sh)")
        control_frame.grid(row=0, column=0, sticky="nsew", **pad)
        control_frame.columnconfigure(0, weight=1)
        control_frame.rowconfigure(0, weight=1)

        control_tabs = ttk.Notebook(control_frame)
        control_tabs.grid(row=0, column=0, sticky="nsew")
        client_tab = ttk.Frame(control_tabs)
        calibration_tab = ttk.Frame(control_tabs)
        control_tabs.add(client_tab, text="クライアント")
        control_tabs.add(calibration_tab, text="キャリブレーション")

        ttk.Label(client_tab, text="Car host (IP またはホスト名)").grid(row=0, column=0, sticky="w")
        ttk.Entry(client_tab, textvariable=self.car_host_var, width=24).grid(
            row=1, column=0, sticky="we", pady=(0, 6)
        )
        ttk.Label(client_tab, text="追加オプション (例: --rotate 180 --flip horizontal)").grid(
            row=0, column=1, sticky="w"
        )
        ttk.Entry(client_tab, textvariable=self.extra_args_var).grid(
            row=1, column=1, columnspan=2, sticky="we", pady=(0, 6)
        )
        ttk.Checkbutton(
            client_tab,
            text="HUDビューア (fpv_hud_viewer.py) を使う（表示のみ）",
            variable=self.use_hud_var,
            command=self._update_client_exec_label,
        ).grid(row=0, column=2, sticky="e", padx=(6, 0))
        ttk.Button(client_tab, text="クライアント起動", command=self.start_control_client).grid(
            row=2, column=0, sticky="we"
        )
        ttk.Button(client_tab, text="クライアント停止", command=self.stop_control_client).grid(
            row=2, column=1, sticky="we"
        )
        self.client_exec_label_var = tk.StringVar()
        ttk.Label(
            client_tab,
            textvariable=self.client_exec_label_var,
            foreground="#555555",
        ).grid(row=2, column=2, sticky="e")
        ttk.Checkbutton(
            client_tab,
            text="録画する（movie/ に保存）",
            variable=self.record_var,
            command=self._update_record_indicator,
        ).grid(row=3, column=0, columnspan=2, sticky="w", pady=(4, 0))
        self.record_label = ttk.Label(client_tab, text="")
        self.record_label.grid(row=3, column=2, sticky="e", pady=(4, 0))
        ttk.Checkbutton(
            client_tab,
            text="スロットル反転 (--invert-throttle / tキー)",
            variable=self.invert_throttle_var,
        ).grid(row=4, column=0, sticky="w", pady=(2, 0))
        ttk.Checkbutton(
            client_tab,
            text="ステアリング反転 (--invert-steer / sキー)",
            variable=self.invert_steer_var,
        ).grid(row=4, column=1, sticky="w", pady=(2, 0))
        ttk.Button(client_tab, text="再起動（設定反映）", command=self.restart_control_client).grid(
            row=4, column=2, sticky="we", pady=(2, 0)
        )
        ttk.Label(client_tab, text="最大速度 (--max-speed)").grid(row=5, column=0, sticky="w", pady=(4, 0))
        ttk.Entry(client_tab, textvariable=self.max_speed_var, width=12).grid(
            row=6, column=0, sticky="we", pady=(0, 2)
        )
        ttk.Label(client_tab, text="ステア感度 (--steer-scale)").grid(row=5, column=1, sticky="w", pady=(4, 0))
        ttk.Entry(client_tab, textvariable=self.steer_scale_var, width=12).grid(
            row=6, column=1, sticky="we", pady=(0, 2)
        )
        ttk.Label(client_tab, text="送信レートHz (--command-rate)").grid(row=5, column=2, sticky="w", pady=(4, 0))
        ttk.Entry(client_tab, textvariable=self.command_rate_var, width=12).grid(
            row=6, column=2, sticky="we", pady=(0, 2)
        )
        ttk.Label(client_tab, text="スロー倍率 (--slow-factor)").grid(row=7, column=0, sticky="w", pady=(4, 0))
        ttk.Entry(client_tab, textvariable=self.slow_factor_var, width=12).grid(
            row=8, column=0, sticky="we", pady=(0, 2)
        )
        ttk.Label(client_tab, text="スローボタン index (--slow-button)").grid(row=7, column=1, sticky="w", pady=(4, 0))
        ttk.Entry(client_tab, textvariable=self.slow_button_var, width=12).grid(
            row=8, column=1, sticky="we", pady=(0, 2)
        )
        client_tab.grid_columnconfigure(0, weight=1)
        client_tab.grid_columnconfigure(1, weight=1)

        calibration_tab.grid_columnconfigure(0, weight=1)
        calibration_tab.grid_columnconfigure(1, weight=1)
        ttk.Label(
            calibration_tab,
            textvariable=self.gamepad_status_var,
            wraplength=420,
            justify="left",
        ).grid(row=0, column=0, columnspan=2, sticky="w", padx=6, pady=(6, 8))
        ttk.Button(calibration_tab, text="キャリブレーション開始", command=self.run_gamepad_calibration).grid(
            row=1, column=0, sticky="we", padx=6
        )
        ttk.Button(calibration_tab, text="設定を再読込", command=self.reload_gamepad_mapping).grid(
            row=1, column=1, sticky="we", padx=6
        )
        ttk.Label(
            calibration_tab,
            text=f"保存先: {self.gamepad_config_path}",
            foreground="#555555",
            justify="left",
            wraplength=420,
        ).grid(row=2, column=0, columnspan=2, sticky="w", padx=6, pady=(6, 2))

        rover_tab.columnconfigure(0, weight=1)
        rover_tab.columnconfigure(1, weight=1)
        rover_tab.rowconfigure(0, weight=1)
        rover_cfg = ttk.LabelFrame(rover_tab, text="ローバー動作設定 (UDP)")
        rover_cfg.grid(row=0, column=0, columnspan=2, sticky="nsew", **pad)
        ttk.Label(
            rover_cfg,
            text="Car host を指定後、設定を送信してください。起動時も自動送信します。",
            foreground="#555555",
            wraplength=420,
            justify="left",
        ).grid(row=0, column=0, columnspan=2, sticky="w", pady=(0, 4))
        ttk.Checkbutton(
            rover_cfg,
            text="IMUテレメトリを有効化 (IMU ON/OFF を送信)",
            variable=self.imu_telemetry_var,
        ).grid(row=1, column=0, sticky="w", padx=(4, 12))
        ttk.Checkbutton(
            rover_cfg,
            text="ヘディングホールドを有効化 (HH ON/OFF を送信)",
            variable=self.heading_hold_var,
        ).grid(row=1, column=1, sticky="w", padx=(4, 12))
        ttk.Button(rover_cfg, text="設定を送信", command=self.apply_rover_settings_from_ui).grid(
            row=2, column=0, sticky="we", padx=(0, 6), pady=(6, 0)
        )
        ttk.Label(
            rover_cfg,
            text="IMU/HoldはデフォルトOFFです。必要なときだけONにして帯域を節約できます。",
            foreground="#666666",
            wraplength=420,
            justify="left",
        ).grid(row=2, column=1, sticky="w", pady=(6, 0))

        experiment_tab.columnconfigure(0, weight=1)
        exp_frame = ttk.LabelFrame(experiment_tab, text="FPV ログ計測")
        exp_frame.grid(row=0, column=0, sticky="nsew", **pad)
        exp_frame.columnconfigure(1, weight=1)

        ttk.Label(exp_frame, text="ラベル (baseline / latest_only など)").grid(row=0, column=0, sticky="w")
        self.exp_label_entry = ttk.Entry(exp_frame, textvariable=self.exp_label_var, width=24)
        self.exp_label_entry.grid(row=0, column=1, sticky="we", pady=(0, 4))

        ttk.Label(exp_frame, text="出力CSV").grid(row=1, column=0, sticky="w")
        ttk.Entry(exp_frame, textvariable=self.exp_file_var, state="readonly").grid(
            row=1, column=1, sticky="we", pady=(0, 6)
        )

        ttk.Label(exp_frame, textvariable=self.exp_status_var, foreground="#555555").grid(
            row=2, column=0, columnspan=2, sticky="w"
        )

        exp_btns = ttk.Frame(exp_frame)
        exp_btns.grid(row=3, column=0, columnspan=2, sticky="we", pady=(6, 0))
        exp_btns.columnconfigure(0, weight=1)
        exp_btns.columnconfigure(1, weight=1)
        self.exp_start_button = ttk.Button(exp_btns, text="ログ開始", command=self.start_experiment_log)
        self.exp_start_button.grid(row=0, column=0, sticky="we", padx=(0, 4))
        self.exp_stop_button = ttk.Button(
            exp_btns,
            text="ログ停止→メトリクス算出",
            command=self.stop_experiment_and_metrics,
        )
        self.exp_stop_button.grid(row=0, column=1, sticky="we", padx=(4, 0))
        self.exp_stop_button.state(["disabled"])

        log_tab.columnconfigure(0, weight=1)
        log_tab.rowconfigure(0, weight=1)
        log_frame = ttk.LabelFrame(log_tab, text="ログ")
        log_frame.grid(row=0, column=0, sticky="nsew", **pad)
        log_frame.columnconfigure(0, weight=1)
        log_frame.rowconfigure(0, weight=1)

        self.log_text = tk.Text(log_frame, height=8, state="disabled")
        self.log_text.grid(row=0, column=0, sticky="nsew")
        scrollbar = ttk.Scrollbar(log_frame, orient="vertical", command=self.log_text.yview)
        scrollbar.grid(row=0, column=1, sticky="ns")
        self.log_text.configure(yscrollcommand=scrollbar.set)

        self._set_heatmap_message("未測定")

    # ---------------------------------------------------------------- commands
    def _sanitize_experiment_label(self, label: str) -> str:
        cleaned = label.strip()
        if not cleaned:
            return "run"
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", cleaned)
        safe = safe.strip("._-")
        return safe or "run"

    def _make_experiment_log_path(self, label: str) -> Path:
        safe = self._sanitize_experiment_label(label)
        ts = time.strftime("%Y%m%d_%H%M%S")
        return LOG_DIR / f"fpv_log_{safe}_{ts}.csv"

    def _update_experiment_path_hint(self) -> None:
        if self.exp_running and self.exp_log_path is not None:
            self.exp_file_var.set(str(self.exp_log_path))
            return
        safe = self._sanitize_experiment_label(self.exp_label_var.get())
        preview = LOG_DIR / f"fpv_log_{safe}_YYYYMMDD_HHMMSS.csv"
        self.exp_file_var.set(str(preview))

    def _set_experiment_running(self, running: bool) -> None:
        if self.exp_start_button is None or self.exp_stop_button is None or self.exp_label_entry is None:
            return
        self.exp_running = running
        if running:
            self.exp_start_button.state(["disabled"])
            self.exp_stop_button.state(["!disabled"])
            self.exp_label_entry.state(["disabled"])
            label = self.exp_label_active or self.exp_label_var.get().strip() or "run"
            self.exp_status_var.set(f"ログ中: {label}")
        else:
            self.exp_start_button.state(["!disabled"])
            if self.exp_log_path:
                self.exp_stop_button.state(["!disabled"])
            else:
                self.exp_stop_button.state(["disabled"])
            self.exp_label_entry.state(["!disabled"])
            self.exp_status_var.set("待機中")
        self._update_experiment_path_hint()

    def start_experiment_log(self) -> None:
        with self.exp_capture_lock:
            if self.exp_capture_proc:
                messagebox.showinfo("実験ログ", "ログは既に収集中です。停止してから再実行してください。")
                return
        label = self.exp_label_var.get().strip() or "run"
        log_path = self._make_experiment_log_path(label)
        cmd = [
            sys.executable or "python3",
            str(TOOLS_DIR / "fpv_log_capture.py"),
            "--out",
            str(log_path),
        ]
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=str(TOOLS_DIR),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
        except FileNotFoundError as exc:
            messagebox.showerror("実験ログ", f"ログ開始に失敗しました: {exc}")
            return

        with self.exp_capture_lock:
            self.exp_capture_proc = proc
        self.exp_log_path = log_path
        self.exp_label_active = label
        self._log(f"実験ログ: 開始 {log_path}")
        self._set_experiment_running(True)
        threading.Thread(
            target=self._stream_process_output_generic,
            args=("LOG", proc, self._on_experiment_log_exit),
            daemon=True,
        ).start()

    def stop_experiment_and_metrics(self) -> None:
        label = self.exp_label_active or self.exp_label_var.get().strip() or "run"
        log_path = self.exp_log_path
        threading.Thread(
            target=self._stop_experiment_and_metrics_worker,
            args=(label, log_path),
            daemon=True,
        ).start()

    def _stop_experiment_and_metrics_worker(self, label: str, log_path: Path | None) -> None:
        with self.exp_capture_lock:
            proc = self.exp_capture_proc
            self.exp_capture_proc = None

        if proc:
            self._log("実験ログ: 停止します。")
            try:
                proc.terminate()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self._log("実験ログ: 停止に時間がかかっています。強制終了します。")
                    proc.kill()
                    proc.wait(timeout=2)
            except OSError as exc:
                self._log(f"実験ログ: 停止に失敗しました: {exc}")

        self.root.after(0, lambda: self._set_experiment_running(False))

        if not log_path:
            self._log("実験ログ: CSV が指定されていません。")
            return
        if not log_path.exists():
            self._log(f"実験ログ: CSV が見つかりません: {log_path}")
            return
        self._run_metrics(log_path, label)

    def _run_metrics(self, log_path: Path, label: str) -> None:
        cmd = [
            sys.executable or "python3",
            str(TOOLS_DIR / "fpv_metrics.py"),
            "--csv",
            str(log_path),
            "--label",
            label,
        ]
        self._log(f"metrics: $ {' '.join(cmd)}")
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, cwd=str(TOOLS_DIR))
        except FileNotFoundError as exc:
            self._log(f"metrics: 起動に失敗しました: {exc}")
            return
        if proc.stdout:
            for line in proc.stdout.splitlines():
                self._log(f"metrics: {line}")
        if proc.stderr:
            for line in proc.stderr.splitlines():
                self._log(f"metrics (stderr): {line}")
        self._log(f"metrics: 終了コード {proc.returncode}")

    def _on_experiment_log_exit(self, rc: int) -> None:
        with self.exp_capture_lock:
            self.exp_capture_proc = None
        self.root.after(0, lambda: self._set_experiment_running(False))

    def refresh_interfaces(self) -> None:
        threading.Thread(target=self._refresh_interfaces, daemon=True).start()

    def _refresh_interfaces(self) -> None:
        names = list_wifi_interfaces()
        if not names:
            self._log("nmcli から Wi-Fi インターフェースを取得できませんでした。")
        self.root.after(0, lambda: self._apply_interfaces(names))

    def _apply_interfaces(self, names: Iterable[str]) -> None:
        values = list(names)
        current = self.hotspot_iface_var.get()
        self.iface_combo["values"] = values
        if current or not values:
            return
        self.hotspot_iface_var.set(values[0])


    def _update_record_indicator(self) -> None:
        if self.recording_active:
            text = "REC ●"
            color = "#d40000"
        elif self.record_var.get():
            text = "REC ○"
            color = "#c26a00"
        else:
            text = "REC --"
            color = "#555555"
        self.record_label.configure(text=text, foreground=color)

    def _update_client_exec_label(self) -> None:
        if self.use_hud_var.get():
            text = "実行: fpv_hud_viewer.py (HUD表示のみ)"
        else:
            text = f"実行: {RUN_SCRIPT.name} (fpv_gamepad_client.py)"
        self.client_exec_label_var.set(text)

    def _send_imu_toggle(self, host: str) -> None:
        if not host:
            return
        payload = "IMU ON" if self.imu_telemetry_var.get() else "IMU OFF"
        addr = (host, 8888)
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.settimeout(0.5)
            sock.sendto(payload.encode("ascii", errors="ignore"), addr)
            sock.close()
            self._log(f"IMU: {payload} を {addr[0]}:{addr[1]} に送信しました。")
        except OSError as exc:
            self._log(f"IMU: 送信に失敗しました ({payload} -> {addr[0]}:{addr[1]}): {exc}")

    def _send_heading_toggle(self, host: str) -> None:
        if not host:
            return
        payload = "HH ON" if self.heading_hold_var.get() else "HH OFF"
        addr = (host, 8888)
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            sock.settimeout(0.5)
            sock.sendto(payload.encode("ascii", errors="ignore"), addr)
            sock.close()
            self._log(f"HEADING HOLD: {payload} を {addr[0]}:{addr[1]} に送信しました。")
        except OSError as exc:
            self._log(f"HEADING HOLD: 送信に失敗しました ({payload} -> {addr[0]}:{addr[1]}): {exc}")

    def _apply_rover_settings(self, host: Optional[str] | None = None) -> None:
        host = host or self.car_host_var.get().strip()
        if not host:
            self._log("ローバー設定: Car host を指定してください。")
            return
        self._send_imu_toggle(host)
        self._send_heading_toggle(host)

    def apply_rover_settings_from_ui(self) -> None:
        host = self.car_host_var.get().strip()
        if not host:
            messagebox.showerror("ローバー設定", "Car host を入力または検出してください。")
            return
        self._apply_rover_settings(host)

    def _format_gamepad_status(self, mapping: Optional[dict[str, object]] | None = None) -> str:
        mapping = mapping if mapping is not None else self.gamepad_mapping
        if not mapping:
            return "現在の設定: 未保存（キャリブレーションを実行してください）"

        axes = mapping.get("axes", {}) if isinstance(mapping, dict) else {}
        buttons = mapping.get("buttons", {}) if isinstance(mapping, dict) else {}
        parts: list[str] = []
        throttle = axes.get("throttle")
        if isinstance(throttle, dict) and "axis" in throttle:
            forward_positive = not throttle.get("invert")
            orient = "前=+ / 後=-" if forward_positive else "前=- / 後=+"
            parts.append(
                f"スロットル axis {throttle.get('axis')} ({orient}) dz={throttle.get('deadzone', 0)}"
            )
        steering = axes.get("steering")
        if isinstance(steering, dict) and "axis" in steering:
            right_positive = not steering.get("invert")
            orient = "右=+ / 左=-" if right_positive else "右=- / 左=+"
            parts.append(
                f"ステアリング axis {steering.get('axis')} ({orient}) dz={steering.get('deadzone', 0)}"
            )
        stop_btn = buttons.get("stop")
        if stop_btn is not None:
            parts.append(f"STOP: button {stop_btn}")
        boost_btn = buttons.get("boost")
        if boost_btn is not None:
            parts.append(f"BOOST: button {boost_btn}")
        return "現在の設定: " + " / ".join(parts)

    def reload_gamepad_mapping(self) -> None:
        mapping = load_mapping(self.gamepad_config_path) or {}
        self.gamepad_mapping = mapping
        self.gamepad_status_var.set(self._format_gamepad_status(mapping))
        axes_cfg = mapping.get("axes", {}) if isinstance(mapping, dict) else {}
        self.invert_throttle_var.set(bool(axes_cfg.get("throttle", {}).get("invert", False)))
        self.invert_steer_var.set(bool(axes_cfg.get("steering", {}).get("invert", False)))
        if mapping:
            self._log(f"ゲームパッド設定を読み込み: {self.gamepad_config_path}")
        else:
            self._log("ゲームパッド設定を読み込めませんでした。キャリブレーションを試してください。")

    def run_gamepad_calibration(self) -> None:
        try:
            mapping = calibrate_gamepad(
                self.root,
                config_path=self.gamepad_config_path,
                initial_mapping=self.gamepad_mapping,
            )
        except Exception as exc:  # pragma: no cover - GUI path
            messagebox.showerror("キャリブレーション", f"キャリブレーションに失敗しました: {exc}")
            return

        self.gamepad_mapping = mapping
        self.gamepad_status_var.set(self._format_gamepad_status(mapping))
        axes_cfg = mapping.get("axes", {}) if isinstance(mapping, dict) else {}
        self.invert_throttle_var.set(bool(axes_cfg.get("throttle", {}).get("invert", False)))
        self.invert_steer_var.set(bool(axes_cfg.get("steering", {}).get("invert", False)))
        self._log(f"ゲームパッド設定を保存: {self.gamepad_config_path}")
        messagebox.showinfo("キャリブレーション", f"設定を保存しました: {self.gamepad_config_path}")

    def start_hotspot(self) -> None:
        iface = self.hotspot_iface_var.get().strip()
        ssid = self.hotspot_ssid_var.get().strip()
        password = self.hotspot_password_var.get().strip()
        if not iface or not ssid or not password:
            messagebox.showerror("ホットスポット", "インターフェース / SSID / パスワードを入力してください。")
            return
        cmd = [
            "nmcli",
            "device",
            "wifi",
            "hotspot",
            "ifname",
            iface,
            "ssid",
            ssid,
            "password",
            password,
        ]
        self._run_once("hotspot", cmd)
        if self.auto_longrange_var.get():
            self._apply_longrange_async(iface)

    def stop_hotspot(self) -> None:
        iface = self.hotspot_iface_var.get().strip()
        if not iface:
            messagebox.showerror("ホットスポット停止", "停止するインターフェースを選択してください。")
            return
        cmd = ["nmcli", "device", "disconnect", iface]
        self._run_once("hotspot", cmd)

    def create_fpvap(self) -> None:
        iface = self.hotspot_iface_var.get().strip()
        ssid = self.hotspot_ssid_var.get().strip()
        password = self.hotspot_password_var.get().strip()
        if not iface or not ssid or not password:
            messagebox.showerror("fpv-ap", "インターフェース / SSID / パスワードを入力してください。")
            return
        cmd = [
            "bash",
            str(TOOLS_DIR / "fpv_ap_setup.sh"),
            "--iface",
            iface,
            "--ssid",
            ssid,
            "--password",
            password,
        ]
        self._run_once("fpv-ap", cmd)

    def start_fpvap(self) -> None:
        iface = self.hotspot_iface_var.get().strip()
        if not iface:
            messagebox.showerror("fpv-ap", "インターフェースを選択してください。")
            return
        cmd = ["bash", str(TOOLS_DIR / "fpv_ap_up.sh"), "--iface", iface]
        self._run_once("fpv-ap", cmd)
        if self.auto_longrange_var.get():
            self._apply_longrange_async(iface)

    def start_fpvap_auto_channel(self) -> None:
        if auto_select_channel is None:
            messagebox.showerror("自動チャネル", "auto_channel_select.py を読み込めません。依存関係を確認してください。")
            return
        if self.auto_channel_running:
            messagebox.showinfo("自動チャネル", "解析中です。完了までお待ちください。")
            return
        iface = self.hotspot_iface_var.get().strip()
        if not iface:
            messagebox.showerror("自動チャネル", "インターフェースを選択してください。")
            return
        if self._is_fpvap_active():
            messagebox.showwarning(
                "自動チャネル",
                "車との接続が切れる可能性があるため実行できません (fpv-ap 起動中)。",
            )
            return
        self._set_auto_channel_busy(True)
        self.auto_channel_thread = threading.Thread(
            target=self._auto_channel_worker,
            args=(iface,),
            daemon=True,
        )
        self.auto_channel_thread.start()

    def _auto_channel_worker(self, iface: str) -> None:
        try:
            if auto_select_channel is None:
                return
            self.root.after(0, lambda: self._set_heatmap_message("スキャン中..."))
            self._log("auto-channel: チャネルスキャンを開始します。")
            with self._temporarily_unmanage_interface(iface):
                result = self._run_auto_channel_scan(iface)
            if result is None:
                return

            self._log("auto-channel: スキャン完了。候補チャネルのスコア:")
            score_table = result.get("score_table", {})
            warnings = result.get("warnings") or []
            for warning in warnings:
                self._log(f"auto-channel (warning): {warning}")
            for ch in CHANNEL_HEATMAP_CHANNELS:
                entry = score_table.get(ch, {})
                busy_pct = entry.get("busy_ratio", 0.0) * 100.0
                noise = entry.get("noise")
                noise_text = f"{noise} dBm" if noise is not None else "--"
                self._log(
                    f"auto-channel:  Ch{ch:<2} score={entry.get('score', 0.0):.2f} "
                    f"busy={busy_pct:.1f}% AP={entry.get('ap_count', 0)} "
                    f"strong={entry.get('strong_count', 0)} noise={noise_text}"
                )
            best_channel = result.get("best_channel")
            if best_channel not in CHANNEL_HEATMAP_CHANNELS:
                self._log("auto-channel: 有効なチャネルが見つかりませんでした。")
                self.root.after(
                    0,
                    lambda: messagebox.showerror("自動チャネル", "候補チャネルを決定できませんでした。ログを確認してください。"),
                )
                return
            best_entry = score_table.get(best_channel, {})
            self._log(
                "auto-channel: 最適チャネル -> Ch{ch} (score={score:.2f})".format(
                    ch=best_channel, score=best_entry.get("score", 0.0)
                )
            )
            self.root.after(0, lambda: self._apply_heatmap_result(result))

            modify_cmd = [
                "nmcli",
                "connection",
                "modify",
                "fpv-ap",
                "802-11-wireless.channel",
                str(best_channel),
            ]
            if not self._run_command("fpv-ap", modify_cmd):
                self.root.after(
                    0,
                    lambda: messagebox.showerror("自動チャネル", "fpv-ap のチャネル更新に失敗しました。ログを確認してください。"),
                )
                return

            up_cmd = ["nmcli", "connection", "up", "fpv-ap", "ifname", iface]
            up_ok = self._run_command("fpv-ap", up_cmd)
            if not up_ok:
                self.root.after(
                    0,
                    lambda: messagebox.showerror("自動チャネル", "fpv-ap の起動に失敗しました。ログを確認してください。"),
                )
                return
            self._log(f"auto-channel: fpv-ap をチャネル {best_channel} で起動しました。")
            if self.auto_longrange_var.get():
                self._apply_longrange_async(iface)
        finally:
            self.auto_channel_thread = None
            self.root.after(0, lambda: self._set_auto_channel_busy(False))

    def _run_auto_channel_scan(self, iface: str) -> dict | None:
        try:
            return auto_select_channel(iface)
        except ChannelSelectionError as exc:
            if self._is_device_busy_error(exc):
                self._log(f"auto-channel: スキャンが失敗しました: {exc}")
                self._log("auto-channel: デバイスが使用中のため再試行します。")
                if self._reset_interface_for_scan(iface):
                    time.sleep(1.0)
                    try:
                        return auto_select_channel(iface)
                    except ChannelSelectionError as retry_exc:
                        self._handle_auto_channel_failure(retry_exc)
                        return None
                self._log("auto-channel: インターフェースのリセットに失敗しました。")
            self._handle_auto_channel_failure(exc)
            return None

    @contextmanager
    def _temporarily_unmanage_interface(self, iface: str):
        """Detach iface from NetworkManager while running raw iw scans."""
        changed = False
        if self._is_interface_managed(iface):
            self._log(f"auto-channel: NetworkManager 管理から {iface} を一時的に切り離します。")
            # Disconnect active profiles but ignore failures (already down, etc.).
            self._run_command("auto-channel", ["nmcli", "device", "disconnect", iface])
            if self._run_command("auto-channel", ["nmcli", "device", "set", iface, "managed", "no"]):
                changed = True
            else:
                self._log("auto-channel: インターフェースを unmanaged 状態にできませんでした。")
        try:
            yield
        finally:
            if changed:
                self._log(f"auto-channel: {iface} を NetworkManager 管理に戻します。")
                self._run_command("auto-channel", ["nmcli", "device", "set", iface, "managed", "yes"])

    def _is_interface_managed(self, iface: str) -> bool:
        cmd = ["nmcli", "-t", "-f", "GENERAL.NM-MANAGED", "device", "show", iface]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, cwd=str(TOOLS_DIR))
        except FileNotFoundError as exc:
            self._log(f"auto-channel: nmcli が見つかりません ({exc})。インターフェースは管理対象と見なします。")
            return True
        if proc.returncode != 0:
            stderr = proc.stderr.strip()
            detail = f": {stderr}" if stderr else ""
            self._log(f"auto-channel: nmcli device show が失敗しました (exit={proc.returncode}){detail}")
            return True
        text = proc.stdout.strip()
        if not text:
            return True
        _, _, raw_value = text.partition(":")
        if not raw_value:
            raw_value = text
        value = raw_value.strip().lower()
        return value != "no"

    def _reset_interface_for_scan(self, iface: str) -> bool:
        self._log(f"auto-channel: {iface} をスキャン用にリセットします。")
        commands = [
            ["ip", "link", "set", iface, "down"],
            ["iw", "dev", iface, "set", "type", "managed"],
            ["ip", "link", "set", iface, "up"],
        ]
        ok = True
        for cmd in commands:
            if not self._run_command("auto-channel", cmd):
                ok = False
        if ok:
            self._log("auto-channel: インターフェースのリセットが完了しました。")
        return ok

    @staticmethod
    def _is_device_busy_error(exc: ChannelSelectionError) -> bool:
        message = str(exc).lower()
        return "device or resource busy" in message or "resource busy" in message

    def _handle_auto_channel_failure(self, exc: ChannelSelectionError) -> None:
        self._log(f"auto-channel: スキャンに失敗しました: {exc}")
        err_msg = str(exc)
        self.root.after(0, lambda msg=err_msg: messagebox.showerror("自動チャネル", msg))

    def _set_auto_channel_busy(self, busy: bool) -> None:
        self.auto_channel_running = busy
        if self.auto_channel_button is None:
            return
        if busy:
            self.auto_channel_button.state(["disabled"])
        else:
            self.auto_channel_button.state(["!disabled"])

    def _set_heatmap_message(self, text: str) -> None:
        if not self.heatmap_rows:
            return
        for row in self.heatmap_rows.values():
            row["info"].configure(text=text)
            row["score"].configure(text="--")
            row["bar_var"].set(0.0)
            row["bar"].configure(style=self.heatmap_styles.get("normal", "Horizontal.TProgressbar"))
            row["label"].configure(foreground="#000000")

    def _apply_heatmap_result(self, result: dict) -> None:
        table = result.get("score_table", {})
        normalized = result.get("normalized_scores", {})
        best = result.get("best_channel")
        for ch in CHANNEL_HEATMAP_CHANNELS:
            row = self.heatmap_rows.get(ch)
            if not row:
                continue
            heat_value = normalized.get(ch, 0.0) * 100.0
            row["bar_var"].set(max(0.0, min(100.0, heat_value)))
            entry = table.get(ch, {})
            busy_pct = entry.get("busy_ratio", 0.0) * 100.0
            noise = entry.get("noise")
            noise_text = f"{noise} dBm" if noise is not None else "-- dBm"
            info_text = (
                f"busy {busy_pct:.1f}% / AP {entry.get('ap_count', 0)} / "
                f"strong {entry.get('strong_count', 0)} / noise {noise_text}"
            )
            row["info"].configure(text=info_text)
            row["score"].configure(text=f"{entry.get('score', 0.0):.2f}")
            style = self.heatmap_styles["best"] if ch == best else self.heatmap_styles["normal"]
            row["bar"].configure(style=style)
            row["label"].configure(foreground="#1f7a33" if ch == best else "#000000")

    def _is_fpvap_active(self) -> bool:
        cmd = ["nmcli", "-t", "-f", "NAME", "connection", "show", "--active"]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, cwd=str(TOOLS_DIR))
        except FileNotFoundError:
            return False
        if proc.returncode != 0:
            return False
        active = {line.strip() for line in proc.stdout.splitlines() if line.strip()}
        return "fpv-ap" in active

    def apply_longrange(self) -> None:
        iface = self.hotspot_iface_var.get().strip()
        if not iface:
            messagebox.showerror("Wi-Fi 省電力の解除", "インターフェースを選択してください。")
            return
        self._apply_longrange_async(iface)

    def check_channel(self) -> None:
        iface = self.hotspot_iface_var.get().strip()
        if not iface:
            messagebox.showerror("チャネル確認", "インターフェースを選択してください。")
            return
        cmd = ["bash", str(TOOLS_DIR / "wifi_channel_check.sh"), "--iface", iface]
        self._run_once("channel", cmd)

    def check_signal_strength(self) -> None:
        iface = self.hotspot_iface_var.get().strip()
        if not iface:
            messagebox.showerror("電波強度", "インターフェースを選択してください。")
            return
        cmd = ["bash", str(TOOLS_DIR / "wifi_signal_monitor.sh"), "--iface", iface]
        self._run_once("signal", cmd)

    def _apply_longrange_async(self, iface: str) -> None:
        cmd = ["bash", str(TOOLS_DIR / "wifi_longrange_tune.sh"), "--iface", iface]
        self._run_once("longrange", cmd)

    def scan_for_cars(self) -> None:
        if find_car is None:
            messagebox.showerror(
                "探索",
                "tools/find_car.py をインポートできません。Python パスを確認してください。",
            )
            return
        if self.scan_thread and self.scan_thread.is_alive():
            messagebox.showinfo("探索", "スキャン中です。完了までお待ちください。")
            return

        def worker() -> None:
            self._log("探索: ブロードキャストを開始します。")
            args = SimpleNamespace(
                network=None,
                iface=None,
                port=find_car.DEFAULT_PORT,
                timeout=find_car.DEFAULT_TIMEOUT,
                attempts=find_car.DEFAULT_ATTEMPTS,
                sweep=self.sweep_var.get(),
            )
            networks = find_car.gather_networks(args)
            if not networks:
                self._log("探索: IPv4 ネットワークが検出されませんでした。インターフェースを確認してください。")
                self.root.after(0, lambda: self.discovery_list.delete(0, tk.END))
                return
            results = find_car.discover(
                networks,
                port=args.port,
                timeout=args.timeout,
                attempts=args.attempts,
                sweep=args.sweep,
            )
            entries = [f"{ip}    reply={reply}" for ip, reply in sorted(results.items())]
            if not entries:
                self._log("探索: 応答がありませんでした。ホスト IP を直接指定してください。")
            self.root.after(0, lambda: self._update_discovery(entries, results))

        self.scan_thread = threading.Thread(target=worker, daemon=True)
        self.scan_thread.start()

    def _update_discovery(self, entries: list[str], raw: dict[str, str]) -> None:
        self.discovery_list.delete(0, tk.END)
        for line in entries:
            self.discovery_list.insert(tk.END, line)
        if raw:
            first_ip = next(iter(sorted(raw)))
            self.car_host_var.set(first_ip)

    def use_selected_ip(self) -> None:
        selection = self.discovery_list.curselection()
        if not selection:
            messagebox.showinfo("IP 選択", "リストから IP を選択してください。")
            return
        value = self.discovery_list.get(selection[0]).split()[0]
        self.car_host_var.set(value)
        self._log(f"探索: {value} を car-host に設定しました。")

    def start_control_client(self) -> None:
        with self.control_proc_lock:
            control_running = self._is_process_running(self.control_proc)
            if not control_running:
                self.control_proc = None
                control_running = False
        hud_running = self._is_process_running(self.hud_proc)
        if not hud_running:
            self.hud_proc = None

        host = self.car_host_var.get().strip()
        extra = shlex.split(self.extra_args_var.get())
        use_hud = self.use_hud_var.get()
        record_args: list[str] = []

        if control_running:
            messagebox.showinfo("クライアント", "既に起動しています。停止してから再実行してください。")
            return
        if hud_running:
            messagebox.showinfo("クライアント", "HUD が既に起動しています。停止してから再実行してください。")
            return

        if use_hud:
            if not host:
                messagebox.showerror("クライアント", "Car host を入力してください。HUDモードでは表示のみです。")
                return
            self._apply_rover_settings(host)
            py_bin = sys.executable or "python3"
            cmd = [
                py_bin,
                str(TOOLS_DIR / "fpv_hud_viewer.py"),
                "--window",
                f"FPV HUD ({host})",
                "--car-host",
                host,
                "--car-port",
                "8888",
                "--video-host",
                "0.0.0.0",
                "--video-port",
                "5000",
                "--telemetry-host",
                "0.0.0.0",
                "--telemetry-port",
                "8890",
                "--rotate",
                "180",
                *extra,
            ]
            if hud_running:
                messagebox.showinfo("クライアント", "HUD が既に起動しています。停止してから再実行してください。")
                return
            self.recording_active = False
        else:
            if not host:
                messagebox.showerror("クライアント", "Car host を入力または検出してください。")
                return
            if any(arg == "--no-video" for arg in extra):
                messagebox.showerror("クライアント", "GUI の操縦には映像受信が必要です。")
                return
            self._apply_rover_settings(host)
            try:
                max_speed_val = int(self.max_speed_var.get())
            except (tk.TclError, ValueError):
                messagebox.showerror("クライアント", "最大速度は整数で入力してください。")
                return
            if max_speed_val < 0:
                max_speed_val = 0
            if max_speed_val > 255:
                max_speed_val = 255
            try:
                steer_scale_val = float(self.steer_scale_var.get())
            except (tk.TclError, ValueError):
                messagebox.showerror("クライアント", "ステア感度は数値で入力してください。")
                return
            if steer_scale_val <= 0:
                messagebox.showerror("クライアント", "ステア感度は 0 より大きい値を入力してください。")
                return
            try:
                command_rate_val = float(self.command_rate_var.get())
            except (tk.TclError, ValueError):
                messagebox.showerror("クライアント", "送信レートは数値で入力してください。")
                return
            if command_rate_val <= 0:
                messagebox.showerror("クライアント", "送信レートは 0 より大きい値を入力してください。")
                return
            try:
                slow_factor_val = float(self.slow_factor_var.get())
            except (tk.TclError, ValueError):
                messagebox.showerror("クライアント", "スロー倍率は数値で入力してください。")
                return
            if slow_factor_val < 0:
                slow_factor_val = 0.0
            if slow_factor_val > 1.0:
                slow_factor_val = 1.0
            slow_button_txt = self.slow_button_var.get().strip()
            slow_button_arg: list[str] = []
            if slow_button_txt:
                try:
                    slow_button_val = int(slow_button_txt)
                    slow_button_arg = ["--slow-button", str(slow_button_val)]
                except ValueError:
                    messagebox.showerror("クライアント", "スローボタン index は整数で入力してください。")
                    return
            record_args = []
            signal_args = []
            invert_args = []
            control_args = [
                "--max-speed",
                str(max_speed_val),
                "--steer-scale",
                f"{steer_scale_val:g}",
                "--command-rate",
                f"{command_rate_val:g}",
                "--slow-factor",
                f"{slow_factor_val:g}",
                *slow_button_arg,
            ]
            movie_dir = TOOLS_DIR / "movie"
            if self.record_var.get():
                movie_dir.mkdir(parents=True, exist_ok=True)
                record_args = ["--record", "--record-dir", str(movie_dir)]
            iface = self.hotspot_iface_var.get().strip()
            if iface:
                signal_args = ["--signal-interface", iface]
            if self.invert_throttle_var.get():
                invert_args.append("--invert-throttle")
            if self.invert_steer_var.get():
                invert_args.append("--invert-steer")

            cmd = [
                sys.executable,
                str(TOOLS_DIR / "fpv_gamepad_client.py"),
                "--rotate", "180", "--flip", "horizontal",
                "--car-host",
                host,
                *extra,
                *record_args,
                *signal_args,
                *invert_args,
                *control_args,
            ]

        try:
            proc = subprocess.Popen(
                cmd,
                cwd=str(TOOLS_DIR),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
            )
        except FileNotFoundError as exc:
            messagebox.showerror("クライアント", f"クライアントを開始できません: {exc}")
            self.recording_active = False
            self._update_record_indicator()
            return
        self._log(f"クライアント: {' '.join(cmd)}")
        with self.control_proc_lock:
            self.control_proc = proc
        self.recording_active = bool(record_args)
        self._update_record_indicator()
        threading.Thread(
            target=self._stream_process_output_with_cleanup,
            args=("クライアント", proc, True, False),
            daemon=True,
        ).start()

    def restart_control_client(self) -> None:
        """Stop then start the client to apply new options (e.g., invert toggles)."""
        running = False
        with self.control_proc_lock:
            running = self.control_proc is not None
        self.stop_control_client()
        delay_ms = 800 if running else 0
        self.root.after(delay_ms, self.start_control_client)

    def stop_control_client(self) -> None:
        with self.control_proc_lock:
            proc = self.control_proc
        hud_proc = self.hud_proc
        if not proc and not hud_proc:
            self._log("クライアント: 停止するプロセスがありません。")
            return

        def worker() -> None:
            if proc:
                self._log("クライアント: 終了シグナルを送信します。")
                try:
                    proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        self._log("クライアント: 強制終了 (SIGKILL)")
                        proc.kill()
                finally:
                    with self.control_proc_lock:
                        self.control_proc = None
            if hud_proc:
                self._log("HUD: 終了シグナルを送信します。")
                try:
                    hud_proc.terminate()
                    try:
                        hud_proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        self._log("HUD: 強制終了 (SIGKILL)")
                        hud_proc.kill()
                finally:
                    self.hud_proc = None

        threading.Thread(target=worker, daemon=True).start()
        self.recording_active = False
        self._update_record_indicator()

    # ----------------------------------------------------------- helpers/logging
    def _handle_tk_exception(self, exc_type, exc_value, exc_tb) -> None:
        trace_chunks = traceback.format_exception(exc_type, exc_value, exc_tb)
        self._log("Tkinter コールバックで未処理の例外が発生しました。")
        for chunk in trace_chunks:
            text = chunk.rstrip("\n")
            if not text:
                continue
            for line in text.splitlines():
                self._log(f"traceback: {line}")
        message = f"{exc_type.__name__}: {exc_value}"
        messagebox.showerror("アプリケーション エラー", f"内部エラーが発生しました。\n{message}")

    def _run_command(self, label: str, cmd: list[str]) -> bool:
        secret = next((cmd[i + 1] for i, token in enumerate(cmd[:-1])
                       if token in {"password", "--password", "--psk"}), None)
        def redact(value: str) -> str:
            return value.replace(secret, "[redacted]") if secret else value

        self._log(f"{label}: $ {shlex.join([redact(item) for item in cmd])}")
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, cwd=str(TOOLS_DIR))
        except OSError as exc:
            self._log(f"{label}: コマンドを実行できません: {redact(str(exc))}")
            return False
        for line in (proc.stdout or "").splitlines():
            self._log(f"{label}: {redact(line)}")
        for line in (proc.stderr or "").splitlines():
            self._log(f"{label} (stderr): {redact(line)}")
        self._log(f"{label}: 終了コード {proc.returncode}")
        return proc.returncode == 0

    def _run_once(self, label: str, cmd: list[str]) -> None:
        threading.Thread(target=lambda: self._run_command(label, cmd), daemon=True).start()

    def _stream_process_output_generic(
        self,
        label: str,
        proc: subprocess.Popen[str],
        on_exit: Optional[Callable[[int], None]] = None,
    ) -> None:
        assert proc.stdout is not None
        for line in proc.stdout:
            self._log(f"{label}: {line.rstrip()}")
        rc = proc.wait()
        self._log(f"{label}: プロセスが終了しました (exit={rc})")
        if on_exit:
            on_exit(rc)

    def _stream_process_output_with_cleanup(
        self,
        label: str,
        proc: subprocess.Popen[str],
        clear_control: bool,
        clear_hud: bool,
    ) -> None:
        assert proc.stdout is not None
        for line in proc.stdout:
            self._log(f"{label}: {line.rstrip()}")
        rc = proc.wait()
        self._log(f"{label}: プロセスが終了しました (exit={rc})")
        if clear_control:
            with self.control_proc_lock:
                if self.control_proc is proc:
                    self.control_proc = None
        if clear_hud and self.hud_proc is proc:
            self.hud_proc = None

    def _log(self, message: str) -> None:
        timestamp = time.strftime("%H:%M:%S")
        line = f"[{timestamp}] {message}"
        self.log_queue.put(line)
        self._append_log_file(line)

    def _append_log_file(self, line: str) -> None:
        if self._log_file_error_reported:
            return
        try:
            with LAUNCHER_LOG_FILE.open("a", encoding="utf-8") as fp:
                fp.write(line + "\n")
        except OSError as exc:
            self._log_file_error_reported = True
            fail_line = f"[{time.strftime('%H:%M:%S')}] ログファイルへの書き込みに失敗しました: {exc}"
            self.log_queue.put(fail_line)

    def _drain_log_queue(self) -> None:
        try:
            while True:
                line = self.log_queue.get_nowait()
                self.log_text.configure(state="normal")
                self.log_text.insert("end", line + "\n")
                self.log_text.configure(state="disabled")
                self.log_text.see("end")
        except queue.Empty:
            pass
        self.root.after(200, self._drain_log_queue)

    def on_close(self) -> None:
        with self.control_proc_lock:
            proc = self.control_proc
        if proc:
            proc.terminate()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
        hud_proc = self.hud_proc
        if hud_proc:
            try:
                hud_proc.terminate()
                hud_proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                hud_proc.kill()
            finally:
                self.hud_proc = None
        with self.exp_capture_lock:
            exp_proc = self.exp_capture_proc
            self.exp_capture_proc = None
        if exp_proc:
            try:
                exp_proc.terminate()
                exp_proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                exp_proc.kill()
        self.root.destroy()

    def run(self) -> None:
        self.root.mainloop()


def main() -> None:
    app = LauncherApp()
    app.run()


if __name__ == "__main__":
    main()
