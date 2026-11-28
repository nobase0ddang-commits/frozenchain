#!/usr/bin/env bash
# 로컬 체인 실행 (프로그램 미리 올린 상태로 시작) — 포그라운드로 계속 돈다
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
PID=$(solana address -k target/deploy/cold_rwa-keypair.json)
exec solana-test-validator --reset --quiet \
  --ledger /tmp/cold-ledger \
  --bpf-program "$PID" target/deploy/cold_rwa.so
