#!/usr/bin/env bash
# 로컬 검증기 + 임시 서버(8790)로 전체 시나리오 점검. 실제 server/data 는 건드리지 않는다.
#   bash scripts/test_localnet.sh            # 기본 시나리오 + 부실·처분 시나리오
set -e
cd "$(dirname "$0")/.."
source scripts/env.sh
ROOT=$(pwd)
PID=$(solana address -k target/deploy/cold_rwa-keypair.json)
pkill -f "solana-test-validator" 2>/dev/null || true
pkill -f "^node index.js" 2>/dev/null || true
sleep 1
nohup setsid solana-test-validator --reset --quiet --ledger /tmp/cold-ledger \
  --bpf-program "$PID" target/deploy/cold_rwa.so > /tmp/validator.log 2>&1 < /dev/null &
for i in $(seq 1 60); do solana -u localhost cluster-version >/dev/null 2>&1 && break; sleep 1; done
solana -u localhost airdrop 100 >/dev/null
rm -rf /tmp/fc_local && mkdir -p /tmp/fc_local/target/idl
cp -r server /tmp/fc_local/ && rm -rf /tmp/fc_local/server/data /tmp/fc_local/server/usdc_mint.json
cp target/idl/cold_rwa.json /tmp/fc_local/target/idl/
cd /tmp/fc_local/server
RPC_URL=http://127.0.0.1:8899 PORT=8790 SIM_SECS=3 AUTO_SAMPLE_SIM=0 nohup setsid env PORT=8790 node index.js > /tmp/fc_local_server.log 2>&1 < /dev/null &
for i in $(seq 1 60); do curl -s localhost:8790/api/info >/dev/null && break; sleep 1; done
cd "$ROOT"
API=http://127.0.0.1:8790 node scripts/smoke.mjs 2>&1 | tail -4
API=http://127.0.0.1:8790 node scripts/smoke_seize.mjs
(cd /tmp/fc_local/server && cp "$ROOT/server/test_sensor.mjs" . && RPC_URL=http://127.0.0.1:8899 API=http://127.0.0.1:8790 node test_sensor.mjs)
