#!/usr/bin/env bash
# 네이티브 타입 체크 (빠른 오류 확인용)
source "$HOME/.cargo/env"
cd "$(dirname "$0")/.."
cargo check --features idl-build 2>&1 | grep -vE '^\s+(Compiling|Checking|Downloaded|Downloading|Updating|Locking|Adding)' | tail -60
