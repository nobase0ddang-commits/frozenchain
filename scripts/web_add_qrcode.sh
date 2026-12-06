#!/usr/bin/env bash
export NVM_DIR="$HOME/.nvm"; source "$NVM_DIR/nvm.sh"
cd "$(dirname "$0")/../web" && npm install --no-audit --no-fund qrcode@1.5.4 2>&1 | tail -2
