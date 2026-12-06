#!/usr/bin/env bash
# 네이티브 테스트 → IDL 생성 → SBPF v3 빌드 → devnet 업그레이드 (Agave 4.x 유지)
set -e
cd "$(dirname "$0")/.."
NEWREL=$(ls -d ~/.local/share/solana/install/releases/stable-*/ | tail -1)
fix_rel() { ln -sfn "${NEWREL}solana-release" ~/.local/share/solana/install/active_release; }
fix_rel
source scripts/env.sh
cargo test -p cold_rwa --lib 2>&1 | grep -E "test result|error\[|^error" | head -10
# IDL (anchor 가 도구를 바꿔 놓을 수 있어 끝나면 되돌림)
anchor idl build -p cold_rwa -o target/idl/cold_rwa.json 2>&1 | grep -E "error|Error" | head -5 || true
fix_rel
ls -la target/idl/cold_rwa.json
grep -c loanMint target/idl/cold_rwa.json || grep -c loan_mint target/idl/cold_rwa.json
cargo-build-sbf --arch v3 --manifest-path programs/cold_rwa/Cargo.toml --sbf-out-dir target/deploy 2>&1 | grep -E "^error|Finished" | head -5
ls -la target/deploy/cold_rwa.so
PID=$(solana address -k target/deploy/cold_rwa-keypair.json)
NEW=$(stat -c %s target/deploy/cold_rwa.so)
CUR=$(solana program show -u devnet "$PID" | awk '/Data Length/{print $3}')
if [ "$NEW" -gt "$CUR" ]; then solana program extend -u devnet "$PID" $((NEW - CUR + 20000)); sleep 3; fi
solana program close -u devnet --buffers >/dev/null 2>&1 || true
solana program deploy -u devnet --with-compute-unit-price 10000 --program-id target/deploy/cold_rwa-keypair.json target/deploy/cold_rwa.so 2>&1 | tail -2
solana balance -u devnet
