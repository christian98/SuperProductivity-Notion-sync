#!/bin/sh
# Builds the plugin file. Fixed timestamps and permissions keep the SHA-256
# the same as long as the code does not change.
set -eu
cd "$(dirname "$0")/.."

set -- manifest.json plugin.js index.html icon.svg LICENSE
OUT="$PWD/notion-two-way-sync.zip"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/notion-sync.XXXXXX")
trap 'rm -rf "$TMP"' EXIT
export TZ=UTC

cp "$@" "$TMP"
cd "$TMP"
chmod 644 "$@"
touch -t 202001010000 "$@"
rm -f "$OUT"
zip -qX9 "$OUT" "$@"
echo "Built $OUT"
