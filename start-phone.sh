#!/usr/bin/env bash
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Get the LTS version from https://nodejs.org then run this again."
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "Installing the TikTok chat package, one moment..."
  npm install
fi
echo
echo "Phone mode: open the 'Control panel on your phone' address below on your phone."
echo "Your phone must be on the same Wi-Fi as this computer."
HOST=0.0.0.0 node server.js
