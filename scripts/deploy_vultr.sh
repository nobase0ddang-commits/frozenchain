#!/usr/bin/env bash
# 프로즌체인 데모 서버를 Vultr(decibot-server)에 배포: /root/frozenchain, systemd frozenchain.service, 포트 8787
# - Node 22 는 /opt/node22 에 따로 설치 (기존 봇과 무관)
# - 자원 제한: MemoryMax=300M, CPUQuota=30%, Nice=10
set -e
cd "$(dirname "$0")/.."
PKG=/tmp/frozenchain_deploy.tgz
mkdir -p /tmp/fc_stage/frozenchain/{server,target/idl,web}
rm -rf /tmp/fc_stage/frozenchain/server/* /tmp/fc_stage/frozenchain/web/*
cp server/index.js server/repair_log.mjs server/package.json server/package-lock.json /tmp/fc_stage/frozenchain/server/
cp server/lender.json server/lender_b.json server/usdc_mint.json server/sensor.json /tmp/fc_stage/frozenchain/server/
# server/data(온도 원본·거래 내역·화물 목록)는 서버 쪽 것을 유지하므로 보내지 않음
cp target/idl/cold_rwa.json /tmp/fc_stage/frozenchain/target/idl/
cp -r web/dist /tmp/fc_stage/frozenchain/web/
cp ~/.config/solana/id.json /tmp/fc_stage/frozenchain/operator.json   # devnet 운영자 키 (테스트 SOL 만)
tar -C /tmp/fc_stage -czf $PKG frozenchain
ls -la $PKG
scp -q $PKG decibot-server:/tmp/
ssh decibot-server bash -s <<'EOF'
set -e
if [ ! -x /opt/node22/bin/node ]; then
  cd /tmp && curl -sSfLO https://nodejs.org/dist/v22.11.0/node-v22.11.0-linux-x64.tar.xz
  mkdir -p /opt/node22 && tar -xJf node-v22.11.0-linux-x64.tar.xz -C /opt/node22 --strip-components=1
fi
/opt/node22/bin/node -v
mkdir -p /root/frozenchain
tar -xzf /tmp/frozenchain_deploy.tgz -C /root --no-same-owner
chmod 600 /root/frozenchain/operator.json /root/frozenchain/server/lender*.json /root/frozenchain/server/usdc_mint.json /root/frozenchain/server/sensor.json
cd /root/frozenchain/server && PATH=/opt/node22/bin:$PATH npm ci --omit=dev --no-audit --no-fund 2>&1 | tail -1
cat > /etc/systemd/system/frozenchain.service <<'UNIT'
[Unit]
Description=FrozenChain demo server (Solana devnet, port 8787)
After=network-online.target

[Service]
WorkingDirectory=/root/frozenchain/server
Environment=RPC_URL=https://api.devnet.solana.com
Environment=KEYPAIR=/root/frozenchain/operator.json
Environment=PORT=8787
Environment=SIM_SECS=10
ExecStart=/opt/node22/bin/node index.js
Restart=always
RestartSec=5
MemoryMax=300M
CPUQuota=30%
Nice=10

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now frozenchain.service
systemctl restart frozenchain.service
ufw allow 8787/tcp >/dev/null && ufw status | grep 8787 | head -1
sleep 12
systemctl is-active frozenchain.service
journalctl -u frozenchain.service -n 4 --no-pager | tail -4
curl -s localhost:8787/api/info | head -c 160; echo
EOF
