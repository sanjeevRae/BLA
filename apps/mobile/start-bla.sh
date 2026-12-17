#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -x node_modules/.bin/expo ]; then
  npm ci --no-fund --no-audit
fi
exec node_modules/.bin/expo start --go --offline --no-dev --minify --port 8094
