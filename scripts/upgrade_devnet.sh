#!/usr/bin/env bash
# devnet 프로그램 업그레이드 (커졌으면 공간 먼저 늘림)
set -e
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
PID=$(solana address -k target/deploy/cold_rwa-keypair.json)
NEW=$(stat -c %s target/deploy/cold_rwa.so)
CUR=$(solana program show -u devnet "$PID" | awk '/Data Length/{print $3}')
echo "현재 ${CUR} / 새 ${NEW} bytes"
if [ "$NEW" -gt "$CUR" ]; then
  solana program extend -u devnet "$PID" $((NEW - CUR + 40000))
fi
solana program deploy -u devnet --with-compute-unit-price 10000 --program-id target/deploy/cold_rwa-keypair.json target/deploy/cold_rwa.so 2>&1 | tail -3
solana balance -u devnet
