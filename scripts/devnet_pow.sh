#!/usr/bin/env bash
# devnet SOL 받기: CLI 에어드랍 재시도 → 부족하면 작업증명(PoW) faucet 채굴
source "$(dirname "$0")/env.sh"
TARGET=${TARGET:-5}
bal() { solana balance -u devnet 2>/dev/null | awk '{print $1}'; }
for amt in 1 1 0.5; do solana airdrop $amt -u devnet 2>&1 | tail -1; sleep 5; done
echo "잔액 $(bal)"
command -v devnet-pow >/dev/null || cargo install devnet-pow 2>&1 | tail -2
while awk "BEGIN{exit !($(bal) < $TARGET)}"; do
  devnet-pow mine -d 3 --reward 0.02 --no-infer -t 5000000000 -u https://api.devnet.solana.com 2>&1 | tail -3
  echo "잔액 $(bal)"
  sleep 2
done
echo "FUNDED $(bal)"
