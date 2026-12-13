#!/bin/sh
# Writes apps-script/Config.gs from VITE_API_TOKEN in .env
set -e
cd "$(dirname "$0")"
TOKEN=$(grep '^VITE_API_TOKEN=' .env | cut -d= -f2-)
[ -n "$TOKEN" ] || { echo "VITE_API_TOKEN missing in .env"; exit 1; }
printf "// Generated from .env by scripts-gen-config.sh. Do not commit.\nconst API_TOKEN = '%s';\n" "$TOKEN" > apps-script/Config.gs
