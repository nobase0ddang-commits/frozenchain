#!/usr/bin/env bash
cd "$(dirname "$0")/.."
git add -A
git -c user.name="nobase0ddang-commits" -c user.email="nobase0ddang-commits@users.noreply.github.com" commit -q -F - <<'EOF'
프로즌체인 MVP: 화물 토큰화·품온 해시체인·질권 동결·담보 보충 요청

- Anchor 프로그램: register/record/pledge/repay/release
- 서버: 센서 수신·원본 저장·해시 검증·시뮬레이터
- 대시보드: 품질→담보가치→대출한도, 담보 보충 요청, 이중담보 시도
- scripts/smoke.mjs 전체 시나리오 18단계 통과 (localnet)

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
git log --oneline | head -3
