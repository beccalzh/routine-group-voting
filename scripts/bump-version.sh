#!/bin/sh
# Stamp a new build version so phones (and LINE's in-app browser) load fresh files.
# Run before committing front-end changes: sh scripts/bump-version.sh
set -e
cd "$(dirname "$0")/../docs"
V=$(date -u +%Y%m%d%H%M%S)
sed -i -E "s/(style\.css|config\.js|app\.js)(\?v=[0-9]+)?\"/\1?v=$V\"/g" index.html
sed -i -E "s/const BUILD = \"[0-9]*\";/const BUILD = \"$V\";/" app.js
printf '{"v":"%s"}\n' "$V" > version.json
echo "version $V"
