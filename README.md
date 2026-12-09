# ❄ 프로즌체인 (FrozenChain)

[![CI](https://github.com/nobase0ddang-commits/frozenchain/actions/workflows/ci.yml/badge.svg)](https://github.com/nobase0ddang-commits/frozenchain/actions/workflows/ci.yml)

## 📌 제출 최종본

> 아래 파일이 전부 최종본입니다. v3·v4·날짜가 붙은 옛 파일은 없습니다.

| 항목 | 파일·링크 |
|---|---|
| 📑 프로젝트 소개서 (피치덱 PDF, 유일한 최종 PDF) | [`docs/FrozenChain_pitch_deck.pdf`](docs/FrozenChain_pitch_deck.pdf) |
| 🎤 3분 피칭 대본 (발표: 박선규) | [`docs/pitch_script_ko.md`](docs/pitch_script_ko.md) |
| 🎬 3분 피칭 영상 (AI 음성) | [FrozenChain_pitch_3min.mp4](https://github.com/nobase0ddang-commits/frozenchain/releases/download/submission-20261209/FrozenChain_pitch_3min.mp4) |
| 🎙 녹음용 영상 | [자막가이드 영상](https://github.com/nobase0ddang-commits/frozenchain/releases/download/submission-20261209/FrozenChain_pitch_subtitle_guide.mp4) · [무음 영상](https://github.com/nobase0ddang-commits/frozenchain/releases/download/submission-20261209/FrozenChain_pitch_silent.mp4) |
| 🖥 데모 영상 | [FrozenChain_demo.mp4](https://github.com/nobase0ddang-commits/frozenchain/releases/download/submission-20261209/FrozenChain_demo.mp4) |
| 🔴 라이브 데모 | **http://64.176.230.17:8787** (Solana devnet, 누구나 직접 조작 가능) |
| 📚 학습자료 · 금융 Q&A | [`docs/study_guide_ko.md`](docs/study_guide_ko.md) · [`docs/financial_QA_ko.md`](docs/financial_QA_ko.md) |

---

**냉동 수산물을 '믿을 수 있는 담보'로 — 품질 연동 담보대출 RWA on Solana**

부산 블록체인 해커톤 2026 · TRACK 01 **Busan RWA**

| | |
|---|---|
| 📜 프로그램 (devnet) | [`GYxERZ4CuAsnPLNXuZovmf6iPaCj6cgctB3tnFpEwHcC`](https://explorer.solana.com/address/GYxERZ4CuAsnPLNXuZovmf6iPaCj6cgctB3tnFpEwHcC?cluster=devnet) |
| 💵 정산 토큰 (devnet 테스트 USDC) | [`AWjtQzbi7mgqrgVsfETUXHyjYKJfo5vSso9piampQXxP`](https://explorer.solana.com/address/AWjtQzbi7mgqrgVsfETUXHyjYKJfo5vSso9piampQXxP?cluster=devnet) |
| ✅ 검증 | 단위 테스트 12개(CI) · 정상 시나리오 27단계 · **부실·처분 31단계** · **센서 서명 위조 시험 9단계** — 로컬 검증기 + devnet 통과 |

---

## 문제

- 냉동창고에 보관 중인 수산물·축산물 재고를 담보로 한 대출은 **이미 존재**한다. 예: IBK저축은행 수산물담보대출(2025.1, 부산·울산·경남, 담보인정비율 최대 70%).
- 담보 확인은 여전히 창고가 써 주는 **종이 확인증**에 의존한다. 2016~17년 냉동육 담보대출 사기에서는 확인증 하나로 같은 고기가 여러 금융사에 중복 담보로 잡혔다. 얽힌 대출은 약 6,000억 원 규모였다.
- 보관 중 온도가 이탈해 품질이 떨어져도 금융기관은 실시간으로 알 수 없다.
- 부산 규제자유특구의 수산물 온도 이력 사업(B-Fresh, 2020~23)은 장비 비용을 낼 고객이 없어 상용화되지 못했다. **프로즌체인은 담보 부실을 직접 줄이는 대출기관을 고객으로 삼는다.**

## 해결 — 담보의 일생을 체인에

| 단계 | 온체인 동작 |
|---|---|
| 1. 입고 | 화물 계정(PDA) 생성, **1kg = 토큰 1개** 발행 (발행·동결 권한은 프로그램만) |
| 2. 품온 기록 | 센서 원본은 서버에, 체인에는 **해시 체인** `H = sha256(이전H ‖ 온도 ‖ 시각 ‖ 원본해시)` 만 기록 |
| 3. 품질 → 담보가치 | 프로그램이 **시간-온도 허용도(TTT)** 원리로 남은 품질 수명을 직접 계산, 담보가치·대출한도 자동 조정 |
| 4. 대출 | 화주·대출기관 공동 서명. **대출금 USDC 송금 + 화물 토큰 동결이 한 거래 안에서 원자적으로** 실행 |
| 5. 이중담보 차단 | 다른 금융사가 같은 화물로 질권을 시도하면 **체인이 거부** |
| 6. 담보 보충 | 대출 잔액 > 대출한도면 `margin_call` 자동 발생 → 부족분 **USDC 일부 상환**으로 해소 |
| 7. 상환·출고 | 전액 상환 시 동결 해제, 출고 시 화물 토큰 소각 |
| 8. 유예 시계 | 보충 요청이 실제로 켜져 있을 때 **누구나** `start_grace` 호출 → 48시간 유예 시작 (상환으로 잔액이 바뀌면 시계 무효) |
| 9. 질권 실행 | 유예 만료 또는 **품온 이탈(담보인정 0%)이면 즉시**, 대출기관 서명으로 동결 해제 → 화물 토큰을 대출기관으로 이전. 채무는 소멸하지 않음 |
| 10. 처분 정산 | 공판장·도매 매각 후 회수액 기록 → 압류 수량만 소각, **잔존 채무 / 초과 회수액 확정** |
| 🔐 센서 서명 | 센서 기기 키(Ed25519)가 `화물·온도·시각·원본해시`에 서명 → **프로그램이 instructions sysvar 로 서명을 직접 검증**. 서버(중계자)는 값을 바꾸거나 지어낼 수 없음 |

```
대출한도 = 감정가 × 남은 품질 수명 × LTV
LTV: 정상 70% · 주의(기준 온도 초과 이력) 50% · 이탈(한계 온도 도달 또는 허용 시간 초과) 0%
```

## 품질 수명 모델 (식품 QA 현장 기준)

냉동식품 업계의 **시간-온도 허용도(Time-Temperature Tolerance)** 원리: 품질 손실은 누적되고 가산된다.

```
소진한 수명 비율 = Σ (온도 Tᵢ 에서 보낸 시간 ÷ 온도 Tᵢ 의 품질 수명)
```

- 품질 수명 점 (Torry Research Station 자료, FAO 수록, 내장 제거·품질 '좋음' 유지 기간)

| 품목군 | -28.9℃ | -20.6℃ | -9.4℃ |
|---|---|---|---|
| 지방어 (고등어·청어) | 180일 | 90일 | 30일 |
| 흰살생선 (대구·명태) | 240일 | 120일 | 30일 |

- 점 사이 온도는 ln(수명)을 직선 보간한다(구간별 Q10과 같음). 가장 따뜻한 점보다 따뜻하면 마지막 구간 기울기로 연장한다. 계산은 **온체인 프로그램 안에서** 수행한다.
- 예: 고등어는 -18℃ 품질 수명이 약 70일이고, -12℃ 에서는 수명이 **1.8배 빨리** 줄어든다.
- 기준 온도 -18℃: 식품공전 냉동제품 보존 기준. 한계 온도 -12℃: Codex CAC/RCP 8(냉동식품 실무규범, 가장 따뜻한 포장 -12℃ 초과 금지).
- 출처: https://www.fao.org/4/x5907e/x5907e01.htm · https://www.fisheries.noaa.gov/s3/2023-12/CXP-CAC-RCP8.pdf

## 보안 설계 (시니어 리뷰 반영)

**1. 질권 실행 — 화주가 막을 수 없는 압류**
- 질권 설정 때 화물 PDA 를 토큰 위임자(`approve`)로 등록한 뒤 동결 → 동결 중엔 화주가 위임을 취소할 수 없음
- 압류 조건은 순수 함수 `can_seize()` 로 분리해 단위 테스트: 질권 없음·정상 화물 거부, 유예 미경과 거부, 배속 반영, **상환 뒤 옛 시계 재사용 거부**, 이탈 즉시, 극단값 포화 연산
- 새 질권마다 유예 시계 초기화, 정산은 `tokens_seized` 만 소각(대출기관 계정의 다른 잔액 보호)
- 모든 신규 명령에서 화물 PDA 시드·bump 재검증(계정 대체 방지)

**2. 센서 서명 — 서버도 위조 못 하는 품온 기록**
- `register_sensor`: SensorBinding PDA 생성 + `cargo.oracle` 을 그 PDA 로 바꿔 **기존 서버 키 경로 봉인**(PDA 는 서명 불가)
- **질권이 설정된 화물은 센서 교체 금지** — 대출 뒤 화주가 자기 키로 바꿔 정상 온도를 주입하는 공격 차단
- `record_temperature_signed`: 직전 명령이 Ed25519 프로그램인지, 서명 1개·패딩 0·**오프셋이 모두 같은 명령 안(u16::MAX)·헤더 뒤**인지, 공개키·메시지(`FROZENCHAIN/reading/v1 ‖ 화물 ‖ 온도 ‖ 시각 ‖ 원본해시`)가 정확히 일치하는지 검사
- 위조 시험(devnet 통과): 서버 키 직접 기록 ✕ · 공격자 키 ✕ · 서명 뒤 온도 변경 ✕ · 다른 화물 서명 재사용 ✕ · 재전송 ✕ · 질권 중 센서 교체 ✕ · 정상 서명 ✓

**devnet 실거래 증거**

| 동작 | 거래 |
|---|---|
| 유예 시계 시작 | [`3b6rgAYM…`](https://explorer.solana.com/tx/3b6rgAYMqxZbaJuMy6CGb3jtE5h6mkFXwkrznGyiztEqAy7PRGYTjY2McjmtQdt5eBFLqZPWn5BZwXMK1TW4fVQi?cluster=devnet) |
| 질권 실행 (이탈 즉시 · 토큰 1,000개 · 채무 $4,000) | [`3uCvMuLc…`](https://explorer.solana.com/tx/3uCvMuLcYTePvjLYJUnY6ufgNaMypAVz8pUMipRb4zkhSTonboTtCoXu3bFQRoEGitNiHAgUBu7basRZ3N7L69Xb?cluster=devnet) |
| 처분 정산 (회수 $3,498.93 · 잔존 채무 $501.07) | [`39V65Sko…`](https://explorer.solana.com/tx/39V65SkoR2NiE1a1V7aPkEWwmioStjWgpxup5wV9cJjRvbhdiFmnrVeGMqBZsADSUahygoQtJuSbMEVYfvUahme6?cluster=devnet) |
| 센서 등록 (서버 키 경로 봉인) | [`4a87xN93…`](https://explorer.solana.com/tx/4a87xN93ugUvgKyCBHp6mW7mEJaWuMU9uNF8AND5z6SzonWga6EUMkYbVQxsUtVgnrCfijNQpLq7HW4r7Wf4fvR7?cluster=devnet) |
| 센서 서명 기록 (Ed25519 + 프로그램 검증) | [`2e5G3bQj…`](https://explorer.solana.com/tx/2e5G3bQjv46Fw7bTzDKX9TWR184ojkQPeFHCsgw3QUST3SFxDuRX8UkyqXfsFsaoEy3X6uTzDmbMSjd27WZb5YCf?cluster=devnet) · [`4rjwGdLS…`](https://explorer.solana.com/tx/4rjwGdLSS4Yx4Lfu5CLQHiHLyhCm1figunHJSPGHEXh1kb8e3hAgirPayB7DzqmBfEXKRsM1QgiE6HyDH4rYeoR2?cluster=devnet) |

## 구조

```
programs/cold_rwa   Anchor 프로그램: register_cargo · register_sensor · record_temperature(_signed) · pledge_cargo · repay_loan
                    · start_grace · seize_collateral · settle_disposal · release_cargo  (+ 단위 테스트 12개)
server/             Node 서버: 센서 수신 → 원본 저장 → 체인 기록, 해시 검증, 시뮬레이터, 테스트 USDC 지갑
web/                React 대시보드: 화물 보기(화주·창고) / 대출기관 보기, 품온·남은 수명 그래프, 거래 내역
sensor/             ESP32 + DS18B20 온도센서 펌웨어와 PC 브리지
scripts/            빌드·배포·시나리오 점검(smoke.mjs, smoke_seize.mjs), test_localnet.sh(로컬 검증기 통합 시험)
```

## 실행

```bash
# 빌드 (devnet 은 SIMD-0500 으로 SBPF v0~v2 배포가 막혀 있어 v3 로 빌드)
cargo-build-sbf --arch v3 --manifest-path programs/cold_rwa/Cargo.toml --sbf-out-dir target/deploy
solana program deploy -u devnet --program-id target/deploy/cold_rwa-keypair.json target/deploy/cold_rwa.so

# 서버 + 대시보드
cd web && npm install && npm run build
cd ../server && npm install && RPC_URL=https://api.devnet.solana.com npm start   # http://localhost:8787

# 단위 테스트
cargo test -p cold_rwa --lib

# 로컬 검증기에서 전체 통합 시험 (정상 27 + 부실·처분 31 + 센서 위조 9단계)
bash scripts/test_localnet.sh
```

## 실제 온도센서

`sensor/README.md` 참고. ESP32 + DS18B20 방수 프로브(약 1.5~2만 원)를 USB로 연결하면, 브리지가 측정값을 `POST /api/readings` 로 올려 체인에 기록한다.

## 한계와 다음 단계

- **센서 신뢰**: 서버 위조·사후 변조는 Ed25519 서명 검증과 해시 체인으로 막는다. 남은 것은 기기 자체 탈취 → 보안칩(ATECC608 등)에 키 보관 + Solana Attestation Service 로 창고·센서 인증, 다중 센서 교차 검증. 데모에서는 서버가 센서 키를 대신 보관한다.
- **데모 서명**: 데모에서는 서버가 화주·대출기관 키를 함께 갖고 서명한다. 실서비스에서는 각자 지갑으로 서명한다.
- **devnet·테스트 USDC**: 실제 자금은 오가지 않는다.
- **이중담보 차단 범위**: 같은 장부(프로즌체인)를 쓰는 금융기관 사이에서 막는다. 토큰 동결은 법적 질권이 아니며, 법적 효력은 동산담보 등기·질권 계약과 함께 운영한다.
- **금융 모델(해커톤 MVP)**: 이자·만기 없음, 처분 회수액은 대출기관 입력(증빙 해시 연동은 다음 단계), 잔존 채무·초과 회수액은 오프체인 추심·반환의 확정 근거로 기록, 감정가는 입고 때 고정(시세 미연동), 담보인정비율 70/50/0%는 시연용 정책값, 1 USDC = 1,400원 고정 환산.
- **품질 수명 수치**: Torry·FAO 지방어 자료를 쓴 시뮬레이션 입력값. 어종·포장·초기 품질에 따라 다르며 파일럿에서 검증한다.
- **로드맵**: 감천항 냉동창고 1곳 + 대출기관 1곳 파일럿(담보관리 서비스) → 2027.2 토큰증권 제도 시행 후 법률·인허가 검토를 거쳐 창고증권 토큰화 → 수입 냉동육·탄소 지표로 확장

## 팀

- 식품기업 QA 현직: 냉동식품 동결 공정 품온 검증, HACCP 팀장교육 수료, 위생사
- 부산 현지 팀원: 현장·사업 개발
