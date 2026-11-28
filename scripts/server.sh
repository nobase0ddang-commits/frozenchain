#!/usr/bin/env bash
# 서버 실행 (localnet 이면 운영자에게 SOL 에어드랍)
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
RPC="${RPC_URL:-http://127.0.0.1:8899}"
if [[ "$RPC" == *127.0.0.1* || "$RPC" == *localhost* ]]; then
  for i in $(seq 1 30); do solana -u "$RPC" cluster-version >/dev/null 2>&1 && break; sleep 1; done
  solana -u "$RPC" airdrop 100 >/dev/null 2>&1 || true
fi
cd server && RPC_URL="$RPC" exec node index.js
