#!/bin/sh
set -eu
root=$(CDPATH= cd -P "$(dirname "$0")/.." && pwd)
python="$root/backend/.venv312/bin/python"
if [ ! -x "$python" ]; then
    echo "Missing backend/.venv312. Run sh scripts/setup.sh first." >&2
    exit 1
fi
exec "$python" -E -s "$root/scripts/start.py" "$@"
