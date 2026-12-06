#!/usr/bin/env bash
# Solana(Agave) 도구를 최신 stable 로 올림
source "$(dirname "$0")/env.sh"
sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)" 2>&1 | tail -3
solana --version
cargo build-sbf --version 2>&1 | head -3
cargo build-sbf --help 2>/dev/null | grep -A2 -- "--arch"
