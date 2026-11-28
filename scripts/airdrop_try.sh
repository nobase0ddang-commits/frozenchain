#!/usr/bin/env bash
source "$(dirname "$0")/env.sh"
ADDR=$(solana address)
for url in https://api.devnet.solana.com https://rpc.ankr.com/solana_devnet https://solana-devnet.drpc.org https://devnet.sonic.game; do
  for amt in 1 0.5; do
    r=$(curl -s -m 15 "$url" -H 'Content-Type: application/json' -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"requestAirdrop\",\"params\":[\"$ADDR\",$(awk "BEGIN{print int($amt*1e9)}")]}")
    echo "$url $amt -> ${r:0:160}"
  done
done
sleep 15
solana balance -u devnet
