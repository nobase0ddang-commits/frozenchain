#!/usr/bin/env bash
# 녹화용: devnet 서버 + 대시보드 (http://localhost:8787), 시뮬레이터 3초 간격
cd "$(dirname "$0")/.."
RPC_URL=https://api.devnet.solana.com SIM_SECS=${SIM_SECS:-3} PORT=8787 exec bash scripts/server.sh
