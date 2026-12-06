#!/usr/bin/env bash
# 지정한 SBPF 버전으로 빌드 후 devnet 업그레이드 시도:  build_arch.sh v3
set -e
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
ARCH=${1:-v3}
anchor build -- --arch "$ARCH" 2>&1 | grep -E "error|Finished" | head -5
PID=$(solana address -k target/deploy/cold_rwa-keypair.json)
NEW=$(stat -c %s target/deploy/cold_rwa.so)
CUR=$(solana program show -u devnet "$PID" | awk '/Data Length/{print $3}')
echo "arch $ARCH: 새 ${NEW} / 현재 ${CUR}"
if [ "$NEW" -gt "$CUR" ]; then solana program extend -u devnet "$PID" $((NEW - CUR + 20000)); sleep 3; fi
solana program close -u devnet --buffers >/dev/null 2>&1 || true
solana program deploy -u devnet --skip-feature-verify --with-compute-unit-price 10000 --program-id target/deploy/cold_rwa-keypair.json target/deploy/cold_rwa.so 2>&1 | tail -3
solana program show -u devnet "$PID" | grep -E "Last Deployed"
solana balance -u devnet
