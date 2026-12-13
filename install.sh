#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ "$(uname -s)" != Darwin ]]; then echo "This installer requires macOS." >&2; exit 1; fi
for tool in node npm python3; do
  command -v "$tool" >/dev/null || { echo "Install $tool first. See the README." >&2; exit 1; }
done
node -e 'if (+process.versions.node.split(".")[0] < 22) process.exit(1)' || { echo "Install Node.js 22 or newer." >&2; exit 1; }
python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' || { echo "Install Python 3.11 or newer." >&2; exit 1; }
if [[ "${1:-}" == --help ]]; then exec python3 scripts/manage.py setup --help; fi
if [[ "${1:-}" == --update ]]; then
  shift
  git pull --ff-only
  exec ./install.sh --keep-defaults "$@"
fi
npm ci --ignore-scripts --no-audit --no-fund
exec python3 scripts/manage.py setup "$@"
