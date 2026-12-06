#!/usr/bin/env bash
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
PID=$(solana address -k target/deploy/cold_rwa-keypair.json)
solana program close -u devnet --buffers 2>&1 | tail -1
echo "--- write-buffer"
OUT=$(solana program write-buffer -u devnet --with-compute-unit-price 10000 target/deploy/cold_rwa.so 2>&1)
echo "$OUT" | tail -3
BUF=$(echo "$OUT" | awk '/Buffer:/{print $2}')
[ -z "$BUF" ] && exit 1
echo "--- upgrade with $BUF"
solana program upgrade -u devnet "$BUF" "$PID" -v 2>&1 | tail -15
solana program show -u devnet "$PID" | grep -E "Data Length|Last Deployed"
solana balance -u devnet
