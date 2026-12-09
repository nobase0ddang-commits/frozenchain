#!/usr/bin/env bash
# 테스트 → IDL → SBPF v3 빌드 (배포 없음). anchor 가 Solana 링크를 바꿔 놓으므로 앞뒤로 되돌린다.
set -e
cd "$(dirname "$0")/.."
REL=$(ls -d "$HOME"/.local/share/solana/install/releases/stable-* | tail -1)
fix_rel() { ln -sfn "$REL/solana-release" "$HOME/.local/share/solana/install/active_release"; }
fix_rel
source scripts/env.sh
cargo test -p cold_rwa --lib 2>&1 | grep -E "test result|error\[|^error" | head -10
anchor idl build -p cold_rwa -o target/idl/cold_rwa.json 2>&1 | grep -E "error|Error" | head -5 || true
fix_rel
solana --version
cargo-build-sbf --arch v3 --manifest-path programs/cold_rwa/Cargo.toml --sbf-out-dir target/deploy 2>&1 | grep -E "^error|Finished|rror" | head -5
ls -la target/deploy/cold_rwa.so target/idl/cold_rwa.json
