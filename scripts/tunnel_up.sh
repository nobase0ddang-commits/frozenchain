#!/usr/bin/env bash
# 공개 터널만 다시 띄움 (최대 4번 재시도)
cd "$(dirname "$0")/.."
for try in 1 2 3 4; do
  pkill -f "cloudflared tunnel" 2>/dev/null; sleep 1
  : > ~/tunnel.log
  nohup setsid bash scripts/tunnel.sh > ~/tunnel.log 2>&1 < /dev/null &
  for i in $(seq 1 25); do
    URL=$(grep -oE "https://[a-z0-9-]+\.trycloudflare\.com" ~/tunnel.log | grep -v "api\." | head -1)
    [ -n "$URL" ] && break
    grep -q "failed" ~/tunnel.log && break
    sleep 1
  done
  [ -n "$URL" ] && break
  echo "try $try: $(grep -oE 'failed.*' ~/tunnel.log | head -1)"
  sleep 20
done
SAMPLE=$(curl -s localhost:8787/api/cargos | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).find(c=>c.status!==3&&c.timeScale===1);console.log(a?a.address:"")})')
[ -n "$SAMPLE" ] && curl -s -X POST -H 'Content-Type: application/json' -d '{"mode":"normal"}' localhost:8787/api/cargos/$SAMPLE/sim >/dev/null
echo "URL=$URL"
echo "SAMPLE=$SAMPLE"
