"""Environment validation helpers for the ground station workflow."""

from __future__ import annotations

import logging
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

PROJECT_ROOT = Path(__file__).resolve().parents[2]
TOOLS_DIR = PROJECT_ROOT / "tools"


def _resolve_root(base_path: Optional[str | Path]) -> Path:
    return Path(base_path).expanduser().resolve() if base_path else PROJECT_ROOT


def check_venv(base_path: Optional[str | Path] = None) -> dict:
    """Verify that .venv exists and contains a Python interpreter."""

    root = _resolve_root(base_path)
    venv_dir = root / ".venv"

    # Prefer POSIX layout but fall back to Windows-style if present.
    python_bin = venv_dir / "bin" / "python"
    activate = venv_dir / "bin" / "activate"
    if not python_bin.exists():
        python_bin = venv_dir / "Scripts" / "python.exe"
        activate = venv_dir / "Scripts" / "activate"

    exists = venv_dir.exists()
    has_python = python_bin.exists()

    status = {
        "ok": exists and has_python,
        "root": str(root),
        "venv_dir": str(venv_dir),
        "python": str(python_bin) if has_python else None,
        "activate": str(activate) if activate.exists() else None,
    }
    if not exists:
        status["error"] = f"Virtual environment not found at {venv_dir}"
    elif not has_python:
        status["error"] = f"Python interpreter missing under {venv_dir}"

    return status


def check_required_paths(base_path: Optional[str | Path] = None) -> dict:
    """Confirm the ground station files/folders that the launcher expects are present."""

    root = _resolve_root(base_path)
    required = {
        "tools_dir": root / "tools",
        "launcher": root / "tools" / "ground_station_launcher.py",
        "run_script": root / "tools" / "run.sh",
        "gamepad_dir": root / "tools" / "gamepad",
        "movie_dir": root / "tools" / "movie",
        "requirements": root / "tools" / "requirements.txt",
    }

    missing = [name for name, path in required.items() if not path.exists()]
    return {
        "ok": not missing,
        "root": str(root),
        "checked": {name: str(path) for name, path in required.items()},
        "missing": missing,
    }


def validate_launcher_path(
    launcher_path: Optional[str | Path] = None, base_path: Optional[str | Path] = None
) -> dict:
    """Validate the path to ground_station_launcher.py."""

    root = _resolve_root(base_path)
    path = Path(launcher_path).expanduser().resolve() if launcher_path else root / "tools" / "ground_station_launcher.py"
    status = {"ok": path.is_file(), "path": str(path)}
    if not status["ok"]:
        status["error"] = f"Launcher not found at {path}"
    return status
