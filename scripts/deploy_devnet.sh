#!/usr/bin/env bash
set -e
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
solana balance -u devnet
solana program deploy -u devnet --with-compute-unit-price 10000 \
  --program-id target/deploy/cold_rwa-keypair.json target/deploy/cold_rwa.so 2>&1 | tail -5
solana program show -u devnet $(solana address -k target/deploy/cold_rwa-keypair.json)
solana balance -u devnet
