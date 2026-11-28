#!/usr/bin/env bash
# 개발 도구 설치 (Rust, Solana CLI, Anchor, Node) — WSL 사용자 권한으로 실행
set -e
if ! command -v rustc >/dev/null 2>&1 && [ ! -x "$HOME/.cargo/bin/rustc" ]; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal
fi
source "$HOME/.cargo/env"
rustc --version

if [ ! -x "$HOME/.local/share/solana/install/active_release/bin/solana" ]; then
  sh -c "$(curl -sSfL https://release.anza.xyz/stable/install)"
fi
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
solana --version

if [ ! -d "$HOME/.nvm" ]; then
  curl -sSfL -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
fi
export NVM_DIR="$HOME/.nvm"; source "$NVM_DIR/nvm.sh"
nvm install 22 >/dev/null
node -v
npm i -g yarn >/dev/null 2>&1 || true

if ! command -v avm >/dev/null 2>&1; then
  cargo install --git https://github.com/coral-xyz/anchor avm --force
fi
avm install 0.31.1
avm use 0.31.1
anchor --version

# PATH 영구 등록
grep -q active_release "$HOME/.bashrc" || echo 'export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"' >> "$HOME/.bashrc"
echo SETUP_DONE
