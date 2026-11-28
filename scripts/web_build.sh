#!/usr/bin/env bash
set -e
export NVM_DIR="$HOME/.nvm"; source "$NVM_DIR/nvm.sh"
cd "$(dirname "$0")/../web" && npm run build 2>&1 | tail -15
