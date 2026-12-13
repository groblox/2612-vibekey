#!/bin/sh
# VibeKey portable launcher for macOS. Double-click to open the UI, or: ./VibeKey.command <command>
cd "$(dirname "$0")" || exit 1
export VIBEKEY_ROOT="$PWD"

# Prefer a bundled runtime (Runtime/node-mac/bin/node) so the folder works on Macs without Node.
[ -x "Runtime/node-mac/bin/node" ] && PATH="$PWD/Runtime/node-mac/bin:$PATH"

fail() {
  echo "$1"
  printf 'Press Return to close. '
  read -r _
  exit 1
}

command -v node >/dev/null 2>&1 || fail "VibeKey needs Node.js 20 or newer. Install it from https://nodejs.org, or unzip the macOS build into $PWD/Runtime/node-mac/"

if [ ! -f dist/cli.js ]; then
  echo "First run: building VibeKey..."
  [ -f node_modules/typescript/bin/tsc ] || npm install --no-audit --no-fund || fail "npm install failed (the first run needs internet)."
  # Call tsc through node: a drive set up on Windows has no macOS shims in node_modules/.bin.
  node node_modules/typescript/bin/tsc -p tsconfig.build.json || fail "Build failed. See the messages above."
fi

if [ $# -eq 0 ]; then
  exec node dist/cli.js ui
fi
exec node dist/cli.js "$@"
