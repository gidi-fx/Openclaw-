#!/bin/sh
set -e

DATA_DIR="${OPENCLAW_DATA_DIR:-/data}"
mkdir -p "$DATA_DIR" "$DATA_DIR/workspace" "$DATA_DIR/screenshots" 2>/dev/null || true

# Render mounts a disk as root. Give it to the runtime user.
if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DATA_DIR" 2>/dev/null || true
  exec gosu node "$@"
fi

exec "$@"
