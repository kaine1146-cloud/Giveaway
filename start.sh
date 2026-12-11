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
echo "Open http://localhost:3000/panel.html in your browser."
node server.js
