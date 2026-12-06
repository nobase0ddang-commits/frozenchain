#!/usr/bin/env bash
# 영상 캡처 전용 로컬 서버 (포트 8788, 샘플 시뮬레이터 자동 시작 안 함). 데이터는 server/data-capture 에 따로
cd "$(dirname "$0")/.."
source scripts/env.sh
pkill -f "PORT=8788" 2>/dev/null
rm -rf /tmp/fc_capture && mkdir -p /tmp/fc_capture && cp -r server /tmp/fc_capture/ && rm -rf /tmp/fc_capture/server/data
mkdir -p /tmp/fc_capture/target/idl /tmp/fc_capture/web && cp target/idl/cold_rwa.json /tmp/fc_capture/target/idl/ && cp -r web/dist /tmp/fc_capture/web/
cd /tmp/fc_capture/server
RPC_URL=https://api.devnet.solana.com PORT=8788 SIM_SECS=3 AUTO_SAMPLE_SIM=0 nohup setsid node index.js > ~/capture_server.log 2>&1 < /dev/null &
for i in $(seq 1 60); do curl -s localhost:8788/api/info >/dev/null && break; sleep 1; done
tail -2 ~/capture_server.log
