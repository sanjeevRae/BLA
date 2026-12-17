#!/bin/sh
set -eu
cd "$(dirname "$0")"
if [ ! -x node_modules/.bin/expo ]; then
  npm ci --no-fund --no-audit
fi
unset EXPO_OFFLINE
echo "Use the same Expo account on this computer and in Expo Go."
if ! node_modules/.bin/expo whoami; then
  node_modules/.bin/expo login
  node_modules/.bin/expo whoami
fi
exec node_modules/.bin/expo start --go --lan --no-dev --minify --port 8094
