#!/usr/bin/env bash
# loader-v4 로 새 주소에 배포 시험 (현재 target/deploy/cold_rwa.so 사용)
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
solana --version
[ -f /tmp/v4-test.json ] || solana-keygen new --no-bip39-passphrase -s -o /tmp/v4-test.json >/dev/null
solana program-v4 --help 2>&1 | head -20
solana program-v4 deploy -u devnet --program-keypair /tmp/v4-test.json target/deploy/cold_rwa.so 2>&1 | tail -6
solana balance -u devnet
