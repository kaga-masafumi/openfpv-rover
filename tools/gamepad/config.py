from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict, Optional

from . import DEFAULT_CONFIG_PATH


def load_mapping(path: Path = DEFAULT_CONFIG_PATH) -> Optional[Dict[str, Any]]:
    """
    Load a saved gamepad mapping if it exists. Returns None on any error.
    """
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    except OSError:
        return None

    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return None

    return data if isinstance(data, dict) else None


def save_mapping(mapping: Dict[str, Any], path: Path = DEFAULT_CONFIG_PATH) -> Path:
    """
    Persist a mapping dictionary to disk, creating directories as needed.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(mapping, indent=2), encoding="utf-8")
    return path
