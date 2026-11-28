# 프로즌체인 (가칭) — 부산 냉동화물 품온 증명 RWA

부산 블록체인 해커톤 2026 · TRACK 01 Busan RWA

> 품온이 증명된 냉동 화물은 더 좋은 담보가 된다.

## Devnet 배포
- 프로그램: [`GYxERZ4CuAsnPLNXuZovmf6iPaCj6cgctB3tnFpEwHcC`](https://explorer.solana.com/address/GYxERZ4CuAsnPLNXuZovmf6iPaCj6cgctB3tnFpEwHcC?cluster=devnet)
- 시나리오 점검용 화물(등록 → 질권 → 이탈 → 담보 보충 요청 → 상환 → 출고): [`EnUJWqs…ykkH`](https://explorer.solana.com/address/EnUJWqsD1F5bPZkUw2zURXf4AF6cioTngGeCHbP1ykkH?cluster=devnet)
- `scripts/smoke.mjs` 전체 18단계 devnet 통과 (2026-11-28)

## 문제
- 감천항 일대에는 냉동창고가 밀집해 있다. 창고에 보관 중인 수산물은 담보로 쓰기 어렵다. 보관하는 동안 품질이 유지됐는지 증명할 수단이 없어서, 대출기관은 담보 가치를 크게 깎는다.
- 온도 이탈(문 열림, 냉동기 고장)이 일어나도 기록이 창고 내부 시스템에만 남는다. 사후에 고치거나 지울 수 있다.

## 해결
1. **입고 = 토큰 발행**: 화물을 등록하면 화물 계정(PDA)이 만들어지고 1kg당 토큰 1개(SPL)가 발행된다.
2. **품온 기록 = 해시 체인**: 센서 원본은 서버에 저장하고, 체인에는 `sha256(이전해시 ‖ 온도 ‖ 시각 ‖ 원본해시)`만 남긴다. 원본을 한 글자라도 바꾸면 검증에서 바로 드러난다.
3. **자동 등급 조정**: 기준 온도(-18℃)를 넘으면 **주의**가 되고 담보인정비율이 70%에서 50%로 내려간다. 한계 온도(-12℃)에 닿거나 기준 초과 누적 시간이 허용치를 넘으면 **이탈**이 되고 비율은 0%가 된다. 이탈은 되돌릴 수 없다.
4. **출고 = 토큰 소각**: 출고하면 토큰 전량을 소각하고 화물 계정을 닫는다.

## 구조
```
programs/cold_rwa   Anchor 프로그램 (register_cargo / record_temperature / release_cargo)
server/             Node 서버: 센서 수신 → 원본 저장 → 체인 기록, 검증 API, 시뮬레이터
web/                React 대시보드 (화물 목록·품온 그래프·담보 한도·검증)
```

## 실행 (WSL)
```bash
# 1) 로컬 검증용 체인
solana-test-validator --reset        # 별도 터미널
solana config set -u localhost
anchor build && anchor deploy

# 2) 서버
cd server && npm install && npm start   # http://localhost:8787

# 3) 대시보드 (개발 모드)
cd web && npm install && npm run dev    # http://localhost:5173
#   또는 npm run build 후 서버가 web/dist 를 같이 서빙
```

Devnet: `solana config set -u devnet` → `anchor deploy --provider.cluster devnet` → `RPC_URL=https://api.devnet.solana.com npm start`

## 실제 센서 연결
ESP32 + DS18B20 등에서 `POST /api/readings` `{ "cargo": "<화물 주소>", "tempC": -19.4, "sensorId": "esp32-01" }`

## 온도 기준 근거 (데모 기본값)
- 냉동식품 보관 기준 -18℃ 이하 (식품공전 냉동 보존 기준)
- 데모에서는 허용 초과 시간을 60초로 줄여서 시연한다. 실제 운영에서는 품목별로 정한다.
