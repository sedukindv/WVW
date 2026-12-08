#!/usr/bin/env bash
# Compatibility entry point. The complete installer lives in the project root.
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
exec bash "$ROOT/install-linux.sh" "$@"
