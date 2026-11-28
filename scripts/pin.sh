#!/usr/bin/env bash
# 솔라나 빌드 도구의 Rust(1.84)가 못 읽는 edition2024 크레이트를 옛 버전으로 고정
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
solana config set -u localhost >/dev/null
for spec in "$@"; do
  name="${spec%@*}"; ver="${spec#*@}"
  cargo update -p "$name" --precise "$ver" 2>&1 | tail -2
done
anchor build 2>&1 | grep -vE '^\s+(Compiling|Downloaded|Downloading)' | grep -E 'error|edition2024|requires|Finished|warning: unused' | head -20
ls target/deploy target/idl
