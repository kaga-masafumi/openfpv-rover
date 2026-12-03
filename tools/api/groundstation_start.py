"""Compose (but do not execute) the commands needed to start the ground station."""

from __future__ import annotations

import logging
import shlex
from pathlib import Path
from typing import Iterable, Optional, Sequence

from .groundstation_env import _resolve_root, check_venv, validate_launcher_path

logger = logging.getLogger(__name__)


class GroundStationStartError(RuntimeError):
    """Raised when a launch command cannot be generated."""


def _normalize_args(extra_args: Optional[Sequence[str] | str]) -> list[str]:
    if extra_args is None:
        return []
    if isinstance(extra_args, str):
        return shlex.split(extra_args)
    return [str(arg) for arg in extra_args if str(arg)]


def build_launcher_command(
    extra_args: Optional[Sequence[str] | str] = None,
    *,
    project_root: Optional[str | Path] = None,
    with_sudo: bool = True,
    activate_venv: bool = True,
    python_bin: Optional[str] = None,
) -> dict:
    """Create a shell command string that starts the ground station GUI.

    The command is *not* executed; callers can hand it to a human or another
    orchestrator. By default the output includes `sudo` because the launcher
    typically manipulates Wi-Fi settings.

    Returns
    -------
    dict
        ``{\"ok\": bool, \"command\": str | None, \"warnings\": list[str]}``
    """

    root = _resolve_root(project_root)
    env_status = check_venv(root)
    launcher_status = validate_launcher_path(base_path=root)

    warnings: list[str] = []
    if not launcher_status.get("ok"):
        error = launcher_status.get("error", "Launcher path invalid")
        raise GroundStationStartError(error)

    python_cmd = python_bin or env_status.get("python") or "python3"
    if activate_venv and not env_status.get("ok"):
        warnings.append(env_status.get("error", "Virtual environment not ready; falling back to system python."))

    cmd_parts = [f"cd {shlex.quote(str(root))}"]
    activate_path = env_status.get("activate")
    if activate_venv and activate_path:
        cmd_parts.append(f"source {shlex.quote(activate_path)}")

    launcher_cmd = f"{shlex.quote(python_cmd)} {shlex.quote(launcher_status['path'])}"
    normalized_args = _normalize_args(extra_args)
    if normalized_args:
        launcher_cmd += " " + " ".join(shlex.quote(arg) for arg in normalized_args)
    if with_sudo:
        launcher_cmd = "sudo " + launcher_cmd

    cmd_parts.append(launcher_cmd)
    command = " && ".join(cmd_parts)

    return {"ok": True, "command": command, "warnings": warnings, "root": str(root)}
