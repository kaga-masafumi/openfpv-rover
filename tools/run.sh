#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -n "${PYTHON:-}" ]]; then
    PY_BIN="$PYTHON"
elif command -v python3 >/dev/null 2>&1; then
    PY_BIN=python3
elif command -v python >/dev/null 2>&1; then
    PY_BIN=python
else
    echo "Error: python interpreter not found. Set \$PYTHON to point to your Python 3 executable." >&2
    exit 1
fi

exec "$PY_BIN" "$SCRIPT_DIR/fpv_gamepad_client.py" \
    --rotate 180 \
    --flip horizontal \
    "$@"
