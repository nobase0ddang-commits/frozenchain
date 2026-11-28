#!/usr/bin/env bash
# 솔라나 빌드 도구(Rust 1.84)와 호환되는 버전으로 Cargo.lock 다시 만들기
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
rustup toolchain install 1.84.0 --profile minimal >/dev/null 2>&1
CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo +1.84.0 generate-lockfile 2>&1 | tail -3
anchor build 2>&1 | grep -vE '^\s+(Compiling|Downloaded|Downloading)' | grep -E 'error|edition2024|requires|Finished' | head -20
ls target/deploy target/idl
