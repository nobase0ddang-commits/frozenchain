#!/usr/bin/env bash
ssh -o BatchMode=yes decibot-server bash -s <<'EOF'
set -e
systemctl stop frozenchain.service
cd /tmp && curl -sSfLO https://nodejs.org/dist/v22.12.0/node-v22.12.0-linux-x64.tar.xz
rm -rf /opt/node22 && mkdir -p /opt/node22 && tar -xJf node-v22.12.0-linux-x64.tar.xz -C /opt/node22 --strip-components=1
/opt/node22/bin/node -v
systemctl start frozenchain.service
sleep 25
systemctl is-active frozenchain.service
journalctl -u frozenchain.service -n 5 --no-pager | cut -c1-200
curl -s -m 10 localhost:8787/api/info | head -c 160; echo
EOF
