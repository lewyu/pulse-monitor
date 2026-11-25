#!/usr/bin/env bash
# Pulse monitor - start from source folder
cd "$(dirname "$0")" || exit 1
exec python3 app.py "$@"
