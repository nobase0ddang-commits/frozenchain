#!/usr/bin/env bash
# 품질 수명 계산 단위 테스트 (네이티브)
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
cargo test -p cold_rwa --lib 2>&1 | grep -E "^test |test result|error|panicked" | head -30
