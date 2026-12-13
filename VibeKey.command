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

command -v node >/dev/null 2>&1 || fail "VibeKey needs Node.js 22.13 or newer. Install it from https://nodejs.org, or unzip the macOS build into $PWD/Runtime/node-mac/"

node scripts/ensure-build.mjs || fail "VibeKey could not be built. See the messages above."

if [ $# -eq 0 ]; then
  exec node dist/cli.js ui
fi
exec node dist/cli.js "$@"
