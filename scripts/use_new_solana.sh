#!/usr/bin/env bash
# 최신 Agave 를 쓰도록 active_release 를 바꾸고 v3 로 빌드·배포 (anchor build 는 쓰지 않음: 도구를 2.3 으로 되돌림)
ls ~/.local/share/solana/install/releases/
NEW=$(ls -d ~/.local/share/solana/install/releases/*/ | grep -v "/2.3.0/" | tail -1)
echo "new release dir: $NEW"
if [ -n "$NEW" ]; then
  ln -sfn "${NEW}solana-release" ~/.local/share/solana/install/active_release
fi
source "$(dirname "$0")/env.sh"
solana --version; cargo-build-sbf --version | head -2
solana feature status -u devnet 2>/dev/null | grep -iE 'sbpf' | head -12
