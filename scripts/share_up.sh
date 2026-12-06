#!/usr/bin/env bash
# 형 공유용: devnet 서버 + 공개 터널을 세션과 상관없이 백그라운드로 띄우고 주소를 출력
cd "$(dirname "$0")/.."
pkill -f "node index.js" 2>/dev/null; pkill -f "cloudflared tunnel" 2>/dev/null; sleep 1
nohup setsid bash scripts/demo_devnet.sh > ~/demo_server.log 2>&1 < /dev/null &
for i in $(seq 1 40); do curl -s localhost:8787/api/info >/dev/null && break; sleep 1; done
nohup setsid bash scripts/tunnel.sh > ~/tunnel.log 2>&1 < /dev/null &
for i in $(seq 1 30); do
  URL=$(grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" ~/tunnel.log | head -1)
  [ -n "$URL" ] && break; sleep 1
done
# 실제 시간으로 만든 샘플 화물이 있으면 정상 보관 시뮬레이터 다시 켜기
SAMPLE=$(curl -s localhost:8787/api/cargos | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).find(c=>c.status!==3&&c.timeScale===1);console.log(a?a.address:"")})')
[ -n "$SAMPLE" ] && curl -s -X POST -H 'Content-Type: application/json' -d '{"mode":"normal"}' localhost:8787/api/cargos/$SAMPLE/sim >/dev/null
echo "URL=$URL"
echo "SAMPLE=$SAMPLE"
