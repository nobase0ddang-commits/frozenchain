#!/usr/bin/env bash
ssh -o BatchMode=yes decibot-server bash -s <<'EOF'
systemctl is-active frozenchain.service
systemctl show frozenchain.service -p NRestarts -p MemoryCurrent
journalctl -u frozenchain.service -n 15 --no-pager | cut -c1-220
curl -s -m 10 localhost:8787/api/info | head -c 200; echo
for s in crypto-arb chain-watch grvt-watch watchbot; do echo "$s: $(systemctl is-active $s)"; done
EOF
