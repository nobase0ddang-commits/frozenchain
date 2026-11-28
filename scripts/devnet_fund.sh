#!/usr/bin/env bash
# devnet 배포에 필요한 SOL 확인·에어드랍 시도
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
ls -la target/deploy/cold_rwa.so | awk '{print "program bytes", $5}'
SIZE=$(stat -c %s target/deploy/cold_rwa.so)
echo "필요 rent(2배 버퍼):"; solana rent -u devnet $((SIZE*2)) 2>&1 | head -1
echo "주소: $(solana address)"
for i in 1 2 3; do solana airdrop 2 -u devnet 2>&1 | tail -1; sleep 3; done
solana balance -u devnet
