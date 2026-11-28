#!/usr/bin/env bash
# 빌드 (처음엔 운영자 키 생성 + 프로그램 ID 동기화)
set -e
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
[ -f "$HOME/.config/solana/id.json" ] || solana-keygen new --no-bip39-passphrase -s -o "$HOME/.config/solana/id.json"
anchor --version; solana --version
anchor keys sync
anchor build 2>&1 | grep -vE '^\s+(Compiling|Downloaded|Downloading)' | tail -30
ls -la target/deploy target/idl
