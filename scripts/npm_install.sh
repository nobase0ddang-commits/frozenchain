#!/usr/bin/env bash
set -e
export NVM_DIR="$HOME/.nvm"; source "$NVM_DIR/nvm.sh"
cd "$(dirname "$0")/.."
(cd server && npm install --no-audit --no-fund)
(cd web && npm install --no-audit --no-fund)
echo NPM_DONE
