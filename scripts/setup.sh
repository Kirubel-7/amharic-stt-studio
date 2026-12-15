#!/bin/sh
set -eu
root=$(CDPATH= cd -P "$(dirname "$0")/.." && pwd)
python="$root/backend/.venv312/bin/python"
if [ ! -x "$python" ]; then
    python=python3.12
    if ! command -v "$python" >/dev/null 2>&1; then
        case $(uname -s) in
            Darwin) echo "Install native Apple Silicon Python 3.12 and use an ARM64 terminal." >&2 ;;
            *) echo "On Ubuntu install python3.12 and python3.12-venv. See docs/SETUP.md." >&2 ;;
        esac
        exit 1
    fi
fi
exec "$python" -I "$root/scripts/setup.py" "$@"
