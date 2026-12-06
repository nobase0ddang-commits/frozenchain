#!/usr/bin/env bash
# 새 도구로 직접 빌드 (arch v3) 후 devnet 업그레이드
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
which cargo-build-sbf; cargo-build-sbf --version
rm -f target/deploy/cold_rwa.so
rm -rf target/sbpfv3-solana-solana
cargo-build-sbf --arch v3 --manifest-path programs/cold_rwa/Cargo.toml --sbf-out-dir target/deploy 2>&1 | grep -vE '^\s+(Compiling|Downloaded|Downloading)|warning|-->|^\s+\||= note' | head -20
ls -la target/deploy/cold_rwa.so || exit 1
PID=$(solana address -k target/deploy/cold_rwa-keypair.json)
solana program close -u devnet --buffers >/dev/null 2>&1 || true
solana program deploy -u devnet --with-compute-unit-price 10000 --program-id target/deploy/cold_rwa-keypair.json target/deploy/cold_rwa.so 2>&1 | tail -3
solana program show -u devnet "$PID" | grep -E "Last Deployed"
solana balance -u devnet
