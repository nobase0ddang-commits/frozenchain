#!/usr/bin/env bash
source "$(dirname "$0")/env.sh"
cd "$(dirname "$0")/.."
for i in $(seq 1 60); do curl -s http://127.0.0.1:8787/api/info >/dev/null && break; sleep 1; done
curl -s http://127.0.0.1:8787/api/info; echo
node scripts/smoke.mjs
