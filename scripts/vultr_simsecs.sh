#!/usr/bin/env bash
# Vultr 데모 서버 시뮬레이터 간격 변경: vultr_simsecs.sh 10
N=${1:-10}
ssh -o BatchMode=yes decibot-server bash -s -- "$N" <<'EOF'
N=$1
sed -i "s/^Environment=SIM_SECS=.*/Environment=SIM_SECS=$N/" /etc/systemd/system/frozenchain.service
systemctl daemon-reload && systemctl restart frozenchain.service && sleep 3 && systemctl is-active frozenchain.service
grep SIM_SECS /etc/systemd/system/frozenchain.service
EOF
