#!/usr/bin/env bash
# Vultr 서버 상태 확인 (읽기만)
ssh -o BatchMode=yes -o ConnectTimeout=10 decibot-server bash -s <<'EOF'
hostname; uptime
echo "--- node"; (node -v || echo none) 2>/dev/null; which node
echo "--- mem/disk"; free -m | head -2; df -h / | tail -1
echo "--- listening"; ss -ltn | awk 'NR>1{print $4}' | sort -u
echo "--- ufw"; ufw status 2>/dev/null | head -12
echo "--- services"; systemctl list-units --type=service --state=running --no-pager | grep -vE "systemd|dbus|ssh|cron|getty|polkit|rsyslog|udev|networkd|resolved|timesyncd|unattended|multipathd|qemu|serial|user@" | head -20
EOF
