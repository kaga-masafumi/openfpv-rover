"""Lightweight Python API surface for controlling and monitoring the FPV rover.

Modules are kept function-focused so they can be exposed directly to tool
orchestration layers (e.g., DeepAgent, LangChain).
"""

from __future__ import annotations

# Re-export the main entry points for convenience.
from .rover_control import DriveSession, backward, forward, set_motor, stop, turn
from .rover_status import camera_status, imu_status, network_status, ping
from .groundstation_env import check_required_paths, check_venv, validate_launcher_path
from .groundstation_start import build_launcher_command

__all__ = [
    "DriveSession",
    "forward",
    "backward",
    "turn",
    "stop",
    "set_motor",
    "ping",
    "network_status",
    "camera_status",
    "imu_status",
    "check_venv",
    "check_required_paths",
    "validate_launcher_path",
    "build_launcher_command",
]
