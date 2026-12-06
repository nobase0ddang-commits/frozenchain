#!/usr/bin/env bash
# 대시보드(localhost:8787)를 임시 공개 주소로 연다 (Cloudflare Quick Tunnel, 계정 불필요)
# 주소는 실행할 때마다 바뀐다. PC가 꺼지거나 이 창을 끄면 닫힌다.
exec ~/bin/cloudflared tunnel --no-autoupdate --url http://localhost:8787
