//! cold_rwa — 냉동 화물 품온 증명 RWA 프로그램
//!
//! 흐름
//! 1. register_cargo   : 창고에 입고된 냉동 화물을 등록하고, 1kg = 토큰 1개로 발행한다.
//! 2. record_temperature: 센서(오라클)가 품온을 기록한다. 원본은 서버에, 체인에는 해시 체인만 남긴다.
//!                        기준을 벗어나면 상태(정상→주의→이탈)와 담보인정비율(LTV)이 자동으로 바뀐다.
//! 3. pledge_cargo     : 소유자와 대출기관이 함께 서명해 질권을 설정한다. 토큰 계정을 동결해
//!                        같은 물량을 다른 곳에 또 담보로 잡을 수 없게 한다(이중담보 방지).
//!                        대출금은 같은 거래 안에서 스테이블코인(USDC)으로 대출기관 → 화주에게 송금된다.
//! 4. repay_loan       : 화주가 스테이블코인으로 상환한다(일부 상환 = 담보 보충). 전액 갚으면 동결이 풀린다.
//! 5. release_cargo    : 출고 시 소유자가 토큰 전량을 소각하고 화물을 '출고' 상태로 닫는다.
//!
//! 담보가치 = 감정가 × 품질계수(quality_bps) / 대출한도 = 담보가치 × LTV
//! 품질계수 = 남은 품질 수명 비율 (시간-온도 허용도, TTT 원리)
//!   - 화물마다 온도별 품질 수명을 3개 점(온도, 일)으로 받는다. 예: 지방어(Torry, FAO)
//!     -28.9℃ 180일 / -20.6℃ 90일 / -9.4℃ 30일
//!   - 기록 사이 구간마다 "그 온도에서 보낸 시간 / 그 온도의 수명" 만큼 소진한다 (누적·가산)
//!   - 점 사이 온도는 ln(수명) 을 직선 보간, 가장 따뜻한 점보다 따뜻하면 마지막 구간 기울기로 연장
//!   - time_scale: 시연용 배속 (1 = 실제 시간). 1초를 몇 초로 볼지
//! LTV: 정상 70%, 주의(기준 온도 초과 이력) 50%, 이탈(한계 온도 도달·허용 시간 초과) 0%
//! 대출 잔액이 대출한도를 넘으면 margin_call(담보 보충 요청)이 켜진다.
//!
//! 온도는 0.1℃ 단위 정수(temp_x10). 예: -18.0℃ → -180
//!
//! 부실·처분 (질권 실행)
//! 6. start_grace      : 담보 보충 요청(margin_call)이 실제로 켜져 있을 때만 누구나 호출해 유예 시계를 시작한다.
//!                        (객관적 조건: 체인 위 대출 잔액 > 대출한도. 상환으로 잔액이 바뀌면 시계는 무효)
//! 7. seize_collateral : 대출기관 서명. 유예기간(48시간, 시연은 배속)이 지나도 해소되지 않았거나,
//!                        품온 이탈(담보인정 0% — 부패 위험)이면 즉시, 동결을 풀고 화물 토큰을 대출기관으로 옮긴다.
//!                        질권 설정 때 화물 PDA 를 토큰 위임자(delegate)로 승인해 두었고, 계정이 동결돼 있어
//!                        화주가 위임을 취소할 수 없다. 압류해도 채무는 소멸하지 않는다 → 잔존 채무를 기록.
//! 8. settle_disposal  : 대출기관이 실물 처분(공판장·도매 매각) 후 회수액을 기록 → 잔존 채무 확정, 화물 종결.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hashv;
use anchor_lang::solana_program::ed25519_program;
use anchor_lang::solana_program::sysvar::instructions as ix_sysvar;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Approve, Burn, FreezeAccount, Mint, MintTo, ThawAccount, Token, TokenAccount, Transfer};

declare_id!("GYxERZ4CuAsnPLNXuZovmf6iPaCj6cgctB3tnFpEwHcC");

pub const STATUS_NORMAL: u8 = 0;
pub const STATUS_WARNING: u8 = 1;
pub const STATUS_BREACH: u8 = 2;
pub const STATUS_RELEASED: u8 = 3;
/// 질권 실행(압류) — 토큰은 대출기관에, 실물 처분 대기
pub const STATUS_SEIZED: u8 = 4;
/// 처분 정산 완료 — 종결
pub const STATUS_SETTLED: u8 = 5;

/// 담보 보충 유예기간 (실제 초). 시연 화물은 time_scale 배속으로 줄어든다.
pub const GRACE_SECS: i64 = 48 * 3600;

/// 압류 가능 여부 (순수 함수 — 단위 테스트 대상)
/// - 질권이 있고, 담보 보충 요청이 켜져 있어야 한다
/// - 품온 이탈(담보인정 0%)이면 유예 없이 즉시
/// - 아니면 유예 시계가 지금 대출 잔액으로 시작됐고, (경과 × 배속) ≥ 유예기간
#[allow(clippy::too_many_arguments)]
pub fn can_seize(
    status: u8,
    pledged: bool,
    margin_call: bool,
    grace_active: bool,
    grace_since: i64,
    grace_loan: u64,
    loan_amount: u64,
    now: i64,
    time_scale: u32,
) -> bool {
    if !pledged || !margin_call || status >= STATUS_RELEASED {
        return false;
    }
    if status == STATUS_BREACH {
        return true;
    }
    grace_active
        && grace_loan == loan_amount
        && now.saturating_sub(grace_since).max(0).saturating_mul(time_scale.max(1) as i64) >= GRACE_SECS
}

/// 상태별 담보인정비율(bps). 정상 70%, 주의 50%, 이탈 0%.
pub const LTV_NORMAL_BPS: u16 = 7000;
pub const LTV_WARNING_BPS: u16 = 5000;
pub const LTV_BREACH_BPS: u16 = 0;

/// 센서 시각이 체인 시각보다 이만큼 이상 앞서면 거부 (초)
pub const MAX_FUTURE_SKEW_SECS: i64 = 120;

/// 수명 단위: 10억 = 수명 전부
pub const LIFE_FULL_PPB: u64 = 1_000_000_000;
/// 온도별 수명 점 개수 (차가운 쪽부터)
pub const PSL_POINTS: usize = 3;

/// 온도 t(0.1℃)에서의 품질 수명(초).
/// 점(temps, days) 사이는 ln(수명) 직선 보간, 가장 따뜻한 점보다 따뜻하면 마지막 구간 기울기로 연장,
/// 가장 차가운 점보다 차가우면 그 점 값으로 고정.
pub fn psl_secs(temps_x10: &[i16; PSL_POINTS], days: &[u16; PSL_POINTS], t_x10: i16) -> f64 {
    let t = t_x10 as f64;
    let x = |i: usize| temps_x10[i] as f64;
    let y = |i: usize| (days[i].max(1) as f64).ln();
    let v = if t <= x(0) {
        y(0)
    } else {
        let mut i = 0;
        while i + 2 < PSL_POINTS && t > x(i + 1) {
            i += 1;
        }
        y(i) + (y(i + 1) - y(i)) * (t - x(i)) / (x(i + 1) - x(i))
    };
    (v.exp() * 86_400.0).max(60.0)
}

/// 상태·품질·LTV·담보 보충 요청을 한 번에 다시 계산
fn recompute(c: &mut Cargo) {
    c.quality_bps = if c.status == STATUS_RELEASED {
        0
    } else {
        (LIFE_FULL_PPB.saturating_sub(c.life_used_ppb) / 100_000) as u16
    };
    c.ltv_bps = match c.status {
        STATUS_NORMAL => LTV_NORMAL_BPS,
        STATUS_WARNING => LTV_WARNING_BPS,
        _ => LTV_BREACH_BPS,
    };
    c.margin_call = c.status < STATUS_RELEASED && c.lender != Pubkey::default() && c.loan_amount > c.loan_limit();
}

/// 온도 1건 반영 (오라클 경로·센서 서명 경로 공용)
fn apply_reading(c: &mut Account<Cargo>, cargo_key: Pubkey, temp_x10: i16, ts: i64, data_hash: [u8; 32]) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    require!(c.status < STATUS_RELEASED, ColdError::AlreadyReleased);
    require!(ts > c.last_ts, ColdError::StaleReading);
    require!(ts <= now + MAX_FUTURE_SKEW_SECS, ColdError::FutureReading);

    if c.reading_count > 0 {
        let dt = (ts - c.last_ts).clamp(0, u32::MAX as i64) as u32;
        // 직전 기록 이후 기준 초과 시간 누적 (실제 시간)
        if temp_x10 > c.max_temp_x10 {
            c.excursion_secs = c.excursion_secs.saturating_add(dt);
        }
        // 품질 수명 소진: 구간 평균 온도에서 보낸 (배속 반영) 시간 / 그 온도의 PSL
        let t_avg = ((c.last_temp_x10 as i32 + temp_x10 as i32) / 2) as i16;
        let eff_secs = dt as f64 * c.time_scale as f64;
        let inc = (eff_secs / psl_secs(&c.psl_temps_x10, &c.psl_days, t_avg) * LIFE_FULL_PPB as f64) as u64;
        c.life_used_ppb = c.life_used_ppb.saturating_add(inc).min(LIFE_FULL_PPB);
    }

    // 해시 체인: H = sha256(이전H || temp(i16 LE) || ts(i64 LE) || 원본데이터 해시)
    let h = hashv(&[
        &c.log_hash,
        &temp_x10.to_le_bytes(),
        &ts.to_le_bytes(),
        &data_hash,
    ]);
    c.log_hash = h.to_bytes();
    c.reading_count = c.reading_count.saturating_add(1);
    c.last_temp_x10 = temp_x10;
    c.last_ts = ts;
    if temp_x10 > c.peak_temp_x10 {
        c.peak_temp_x10 = temp_x10;
    }

    // 상태 판정 — 이탈은 되돌릴 수 없고, 주의는 한 번 뜨면 이력으로 남는다
    let prev = c.status;
    if c.status != STATUS_BREACH {
        if temp_x10 >= c.critical_temp_x10 || c.excursion_secs > c.tolerance_secs {
            c.status = STATUS_BREACH;
        } else if temp_x10 > c.max_temp_x10 {
            c.status = STATUS_WARNING;
        }
    }
    let prev_margin = c.margin_call;
    recompute(c);
    if c.margin_call && !prev_margin {
        emit!(MarginCall {
            cargo: cargo_key,
            lender: c.lender,
            loan_amount: c.loan_amount,
            loan_limit: c.loan_limit(),
            ts,
        });
    }

    emit!(TemperatureRecorded {
        cargo: cargo_key,
        temp_x10,
        ts,
        data_hash,
        log_hash: c.log_hash,
        status: c.status,
    });
    if prev != c.status {
        emit!(StatusChanged {
            cargo: cargo_key,
            from: prev,
            to: c.status,
            ts,
        });
    }
    Ok(())
}

/// 센서가 서명하는 메시지 (도메인 구분자 + 화물 + 온도 + 시각 + 원본 해시)
pub const SENSOR_DOMAIN: &[u8] = b"FROZENCHAIN/reading/v1";
pub fn sensor_message(cargo: &Pubkey, temp_x10: i16, ts: i64, data_hash: &[u8; 32]) -> Vec<u8> {
    let mut m = Vec::with_capacity(SENSOR_DOMAIN.len() + 32 + 2 + 8 + 32);
    m.extend_from_slice(SENSOR_DOMAIN);
    m.extend_from_slice(cargo.as_ref());
    m.extend_from_slice(&temp_x10.to_le_bytes());
    m.extend_from_slice(&ts.to_le_bytes());
    m.extend_from_slice(data_hash);
    m
}

/// Ed25519 프로그램 명령 데이터가 '서명 1개, 공개키·메시지가 같은 명령 안에 있고, 기대값과 일치'하는지 확인.
/// 레이아웃: [개수 u8][패딩 u8] + 오프셋 14바이트(sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_len, msg_ix — 각 u16 LE) + 데이터
/// 다른 명령의 데이터를 가리키는 오프셋(ix != u16::MAX)은 거부한다 — 검증된 값과 비교한 값이 다른 곳을 보는 공격 방지.
pub fn ed25519_ix_matches(data: &[u8], pubkey: &[u8; 32], msg: &[u8]) -> bool {
    if data.len() < 16 || data[0] != 1 || data[1] != 0 {
        return false;
    }
    let u = |i: usize| u16::from_le_bytes([data[i], data[i + 1]]) as usize;
    let (sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_len, msg_ix) = (u(2), u(4), u(6), u(8), u(10), u(12), u(14));
    if sig_ix != u16::MAX as usize || pk_ix != u16::MAX as usize || msg_ix != u16::MAX as usize {
        return false;
    }
    // 오프셋은 헤더(16바이트) 뒤만 허용
    if sig_off < 16 || pk_off < 16 || msg_off < 16 {
        return false;
    }
    if sig_off + 64 > data.len() || pk_off + 32 > data.len() || msg_off + msg_len > data.len() {
        return false;
    }
    &data[pk_off..pk_off + 32] == pubkey && &data[msg_off..msg_off + msg_len] == msg
}

#[program]
pub mod cold_rwa {
    use super::*;

    #[allow(clippy::too_many_arguments)]
    pub fn register_cargo(
        ctx: Context<RegisterCargo>,
        cargo_id: u64,
        product: String,
        warehouse: String,
        weight_kg: u64,
        max_temp_x10: i16,
        critical_temp_x10: i16,
        tolerance_secs: u32,
        appraised_value: u64,
        oracle: Pubkey,
        psl_temps_x10: [i16; PSL_POINTS],
        psl_days: [u16; PSL_POINTS],
        time_scale: u32,
        loan_mint: Pubkey,
    ) -> Result<()> {
        require!(product.len() <= Cargo::MAX_TEXT, ColdError::TextTooLong);
        require!(psl_days.iter().all(|d| *d > 0), ColdError::InvalidPsl);
        // 온도는 차가운 쪽부터 오름차순, 차가울수록 수명이 길어야 한다
        for i in 0..PSL_POINTS - 1 {
            require!(psl_temps_x10[i] < psl_temps_x10[i + 1], ColdError::InvalidPsl);
            require!(psl_days[i] >= psl_days[i + 1], ColdError::InvalidPsl);
        }
        require!(time_scale >= 1, ColdError::InvalidPsl);
        require!(warehouse.len() <= Cargo::MAX_TEXT, ColdError::TextTooLong);
        require!(weight_kg > 0, ColdError::InvalidWeight);
        require!(critical_temp_x10 > max_temp_x10, ColdError::InvalidThreshold);

        let now = Clock::get()?.unix_timestamp;
        let cargo_key = ctx.accounts.cargo.key();
        let c = &mut ctx.accounts.cargo;
        c.owner = ctx.accounts.owner.key();
        c.oracle = oracle;
        c.mint = ctx.accounts.mint.key();
        c.cargo_id = cargo_id;
        c.product = product;
        c.warehouse = warehouse;
        c.weight_kg = weight_kg;
        c.max_temp_x10 = max_temp_x10;
        c.critical_temp_x10 = critical_temp_x10;
        c.tolerance_secs = tolerance_secs;
        c.appraised_value = appraised_value;
        c.status = STATUS_NORMAL;
        c.lender = Pubkey::default();
        c.loan_amount = 0;
        c.loan_mint = loan_mint;
        c.psl_temps_x10 = psl_temps_x10;
        c.psl_days = psl_days;
        c.time_scale = time_scale;
        c.life_used_ppb = 0;
        recompute(c);
        c.reading_count = 0;
        c.last_temp_x10 = 0;
        c.peak_temp_x10 = i16::MIN;
        c.last_ts = 0;
        c.excursion_secs = 0;
        // 해시 체인 시작점 = 화물 주소
        c.log_hash = cargo_key.to_bytes();
        c.created_ts = now;
        c.bump = ctx.bumps.cargo;

        // 1kg = 토큰 1개 발행 (발행 권한은 화물 PDA)
        let owner_key = c.owner;
        let id_bytes = cargo_id.to_le_bytes();
        let seeds: &[&[u8]] = &[b"cargo", owner_key.as_ref(), &id_bytes, &[c.bump]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                MintTo {
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.owner_token_account.to_account_info(),
                    authority: ctx.accounts.cargo.to_account_info(),
                },
                &[seeds],
            ),
            weight_kg,
        )?;

        emit!(CargoRegistered {
            cargo: cargo_key,
            owner: owner_key,
            mint: ctx.accounts.mint.key(),
            weight_kg,
        });
        Ok(())
    }

    pub fn record_temperature(
        ctx: Context<RecordTemperature>,
        temp_x10: i16,
        ts: i64,
        data_hash: [u8; 32],
    ) -> Result<()> {
        let cargo_key = ctx.accounts.cargo.key();
        apply_reading(&mut ctx.accounts.cargo, cargo_key, temp_x10, ts, data_hash)
    }

    /// 센서 등록(교체): 화주가 화물에 센서 공개키를 묶는다. 이후 이 화물은 센서 서명 경로로만 기록할 수 있다
    /// (서버 오라클 키 경로는 oracle 을 바인딩 PDA 로 바꿔 막는다 — PDA 는 서명할 수 없으므로).
    pub fn register_sensor(ctx: Context<RegisterSensor>, sensor: Pubkey) -> Result<()> {
        require!(ctx.accounts.cargo.status < STATUS_RELEASED, ColdError::AlreadyReleased);
        let b = &mut ctx.accounts.sensor_binding;
        b.cargo = ctx.accounts.cargo.key();
        b.sensor = sensor;
        b.bound_ts = Clock::get()?.unix_timestamp;
        b.bump = ctx.bumps.sensor_binding;
        let binding_key = b.key();
        ctx.accounts.cargo.oracle = binding_key;
        emit!(SensorBound { cargo: b.cargo, sensor, ts: b.bound_ts });
        Ok(())
    }

    /// 센서 서명 기록: 누구나 중계(relayer)할 수 있지만, 같은 거래의 바로 앞 명령이
    /// Ed25519 프로그램의 서명 검증이어야 하고, 그 공개키 = 등록된 센서, 메시지 = 이 화물·온도·시각·원본해시여야 한다.
    /// → 중계 서버가 값을 바꾸면 서명이 맞지 않아 체인이 거부한다. 재전송은 ts 단조 증가로 막는다.
    pub fn record_temperature_signed(
        ctx: Context<RecordTemperatureSigned>,
        temp_x10: i16,
        ts: i64,
        data_hash: [u8; 32],
    ) -> Result<()> {
        let cargo_key = ctx.accounts.cargo.key();
        let ixs = ctx.accounts.instructions.to_account_info();
        let cur = ix_sysvar::load_current_index_checked(&ixs)?;
        require!(cur > 0, ColdError::BadSensorSignature);
        let prev = ix_sysvar::load_instruction_at_checked((cur - 1) as usize, &ixs)?;
        require!(prev.program_id == ed25519_program::ID, ColdError::BadSensorSignature);
        let msg = sensor_message(&cargo_key, temp_x10, ts, &data_hash);
        require!(
            ed25519_ix_matches(&prev.data, &ctx.accounts.sensor_binding.sensor.to_bytes(), &msg),
            ColdError::BadSensorSignature
        );
        apply_reading(&mut ctx.accounts.cargo, cargo_key, temp_x10, ts, data_hash)
    }

    /// 질권 설정: 소유자 + 대출기관 공동 서명. 대출 금액은 현재 대출한도 이내여야 한다.
    pub fn pledge_cargo(ctx: Context<PledgeCargo>, loan_amount: u64) -> Result<()> {
        let c = &ctx.accounts.cargo;
        require!(c.status != STATUS_RELEASED, ColdError::AlreadyReleased);
        require!(c.status != STATUS_BREACH, ColdError::CargoBreached);
        require!(c.lender == Pubkey::default(), ColdError::AlreadyPledged);
        require!(loan_amount > 0 && loan_amount <= c.loan_limit(), ColdError::OverLoanLimit);

        let owner_key = c.owner;
        let id_bytes = c.cargo_id.to_le_bytes();
        let bump = c.bump;
        let seeds: &[&[u8]] = &[b"cargo", owner_key.as_ref(), &id_bytes, &[bump]];
        // 질권 실행 대비: 화물 PDA 를 화물 토큰 전량의 위임자로 승인 (동결 뒤에는 화주가 취소할 수 없다)
        token::approve(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Approve {
                    to: ctx.accounts.owner_token_account.to_account_info(),
                    delegate: ctx.accounts.cargo.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            ctx.accounts.owner_token_account.amount,
        )?;
        token::freeze_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            FreezeAccount {
                account: ctx.accounts.owner_token_account.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                authority: ctx.accounts.cargo.to_account_info(),
            },
            &[seeds],
        ))?;

        // 대출금 송금: 대출기관 스테이블코인 계정 → 화주 계정 (같은 거래 안에서 원자적으로)
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.lender_settle.to_account_info(),
                    to: ctx.accounts.owner_settle.to_account_info(),
                    authority: ctx.accounts.lender.to_account_info(),
                },
            ),
            loan_amount,
        )?;

        let cargo_key = ctx.accounts.cargo.key();
        // 새 질권 = 새 유예 시계: 예전 대출의 시계·압류 기록이 남아 있어도 비활성으로 초기화
        let e = &mut ctx.accounts.enforcement;
        e.cargo = cargo_key;
        e.lender = ctx.accounts.lender.key();
        e.active = false;
        e.grace_since = 0;
        e.loan_at_start = 0;
        e.bump = ctx.bumps.enforcement;
        let c = &mut ctx.accounts.cargo;
        c.lender = ctx.accounts.lender.key();
        c.loan_amount = loan_amount;
        recompute(c);
        emit!(Pledged {
            cargo: cargo_key,
            lender: c.lender,
            loan_amount,
        });
        Ok(())
    }

    /// 상환: 화주가 스테이블코인으로 대출기관에 갚는다. amount = 0 이면 전액.
    /// 일부 상환은 담보 보충(대출 잔액을 한도 아래로), 전액 상환하면 질권 해제 + 토큰 동결 해제.
    pub fn repay_loan(ctx: Context<RepayLoan>, amount: u64) -> Result<()> {
        let c = &ctx.accounts.cargo;
        require!(c.lender != Pubkey::default(), ColdError::NotPledged);
        require!(c.status < STATUS_RELEASED, ColdError::AlreadySeized);
        let pay = if amount == 0 { c.loan_amount } else { amount };
        require!(pay > 0 && pay <= c.loan_amount, ColdError::InvalidAmount);

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_settle.to_account_info(),
                    to: ctx.accounts.lender_settle.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            pay,
        )?;

        let full = pay == c.loan_amount;
        if full {
            let owner_key = c.owner;
            let id_bytes = c.cargo_id.to_le_bytes();
            let bump = c.bump;
            let seeds: &[&[u8]] = &[b"cargo", owner_key.as_ref(), &id_bytes, &[bump]];
            token::thaw_account(CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                ThawAccount {
                    account: ctx.accounts.owner_token_account.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    authority: ctx.accounts.cargo.to_account_info(),
                },
                &[seeds],
            ))?;
        }
        let cargo_key = ctx.accounts.cargo.key();
        let c = &mut ctx.accounts.cargo;
        let lender = c.lender;
        c.loan_amount -= pay;
        if full {
            c.lender = Pubkey::default();
        }
        recompute(c);
        emit!(Repaid {
            cargo: cargo_key,
            lender,
            amount: pay,
            remaining: c.loan_amount,
        });
        Ok(())
    }

    pub fn release_cargo(ctx: Context<ReleaseCargo>) -> Result<()> {
        let c = &ctx.accounts.cargo;
        require!(c.status < STATUS_RELEASED, ColdError::AlreadyReleased);
        require!(c.lender == Pubkey::default(), ColdError::StillPledged);
        let amount = c.weight_kg;
        token::burn(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Burn {
                    mint: ctx.accounts.mint.to_account_info(),
                    from: ctx.accounts.owner_token_account.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )?;
        let c = &mut ctx.accounts.cargo;
        let from = c.status;
        c.status = STATUS_RELEASED;
        recompute(c);
        emit!(StatusChanged {
            cargo: c.key(),
            from,
            to: STATUS_RELEASED,
            ts: Clock::get()?.unix_timestamp,
        });
        Ok(())
    }

    /// 유예 시계 시작·갱신 (누구나 호출 가능, 수수료는 호출자 부담).
    /// 체인 위 조건(질권 + 담보 보충 요청)이 참일 때만 동작하므로 악의적으로 앞당길 수 없다.
    /// 상환으로 대출 잔액이 바뀐 뒤 다시 보충 요청이 켜지면 시계를 새로 시작한다.
    pub fn start_grace(ctx: Context<StartGrace>) -> Result<()> {
        let c = &ctx.accounts.cargo;
        require!(c.status < STATUS_RELEASED, ColdError::AlreadyReleased);
        require!(c.lender != Pubkey::default(), ColdError::NotPledged);
        require!(c.margin_call, ColdError::NoMarginCall);
        let now = Clock::get()?.unix_timestamp;
        let e = &mut ctx.accounts.enforcement;
        let fresh = !e.active || e.cargo != c.key() || e.loan_at_start != c.loan_amount || e.lender != c.lender;
        if fresh {
            e.cargo = c.key();
            e.lender = c.lender;
            e.active = true;
            e.grace_since = now;
            e.loan_at_start = c.loan_amount;
            e.bump = ctx.bumps.enforcement;
            let deadline = now.saturating_add(GRACE_SECS / c.time_scale.max(1) as i64);
            emit!(GraceStarted {
                cargo: c.key(),
                lender: c.lender,
                loan_amount: c.loan_amount,
                loan_limit: c.loan_limit(),
                since: now,
                deadline,
            });
        }
        Ok(())
    }

    /// 질권 실행(압류). 대출기관 서명 필요. 조건은 can_seize 참고.
    /// 동결 해제 → 위임 권한(화물 PDA)으로 화물 토큰 전량을 대출기관 계정으로 이전 → 상태 '압류'.
    /// 채무는 남는다: 압류 시점 채무·담보가치를 기록하고 처분 정산(settle_disposal)을 기다린다.
    pub fn seize_collateral(ctx: Context<SeizeCollateral>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let c = &ctx.accounts.cargo;
        let e = &ctx.accounts.enforcement;
        require!(c.lender == ctx.accounts.lender.key(), ColdError::NotLender);
        require!(
            can_seize(
                c.status,
                c.lender != Pubkey::default(),
                c.margin_call,
                e.active && e.cargo == c.key(),
                e.grace_since,
                e.loan_at_start,
                c.loan_amount,
                now,
                c.time_scale,
            ),
            ColdError::NotSeizable
        );
        let amount = ctx.accounts.owner_token_account.amount;
        require!(
            ctx.accounts.owner_token_account.delegate == Some(c.key()).into()
                && ctx.accounts.owner_token_account.delegated_amount >= amount,
            ColdError::NoDelegate
        );

        let owner_key = c.owner;
        let id_bytes = c.cargo_id.to_le_bytes();
        let bump = c.bump;
        let seeds: &[&[u8]] = &[b"cargo", owner_key.as_ref(), &id_bytes, &[bump]];
        token::thaw_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            ThawAccount {
                account: ctx.accounts.owner_token_account.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                authority: ctx.accounts.cargo.to_account_info(),
            },
            &[seeds],
        ))?;
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_token_account.to_account_info(),
                    to: ctx.accounts.lender_token_account.to_account_info(),
                    authority: ctx.accounts.cargo.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )?;

        let cargo_key = ctx.accounts.cargo.key();
        let c = &mut ctx.accounts.cargo;
        let e = &mut ctx.accounts.enforcement;
        let breach = c.status == STATUS_BREACH;
        e.cargo = cargo_key;
        e.lender = c.lender;
        e.active = false;
        e.seized_ts = now;
        e.debt_at_seizure = c.loan_amount;
        e.collateral_at_seizure = c.collateral_value();
        e.tokens_seized = amount;
        e.immediate = breach;
        if e.bump == 0 {
            e.bump = ctx.bumps.enforcement;
        }
        let from = c.status;
        c.status = STATUS_SEIZED;
        recompute(c);
        emit!(Seized {
            cargo: cargo_key,
            lender: c.lender,
            tokens: amount,
            debt: c.loan_amount,
            collateral_value: e.collateral_at_seizure,
            immediate: breach,
            ts: now,
        });
        emit!(StatusChanged { cargo: cargo_key, from, to: STATUS_SEIZED, ts: now });
        Ok(())
    }

    /// 처분 정산: 대출기관이 실물 매각 후 회수액(proceeds)을 기록하고 압류 토큰을 소각한다.
    /// 잔존 채무 = 압류 시 채무 − 회수액 (음수면 초과 회수액 → 화주 반환 의무로 기록).
    /// 잔존 채무·초과 회수액은 오프체인 채권 추심·반환의 확정 근거로 쓰인다 (온체인 추가 상환 경로는 로드맵).
    pub fn settle_disposal(ctx: Context<SettleDisposal>, proceeds: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(ctx.accounts.cargo.status == STATUS_SEIZED, ColdError::NotSeized);
        require!(ctx.accounts.cargo.lender == ctx.accounts.lender.key(), ColdError::NotLender);
        // 압류 때 옮긴 수량만 소각 (대출기관 계정의 다른 잔액은 건드리지 않음)
        let amount = ctx.accounts.enforcement.tokens_seized;
        require!(ctx.accounts.lender_token_account.amount >= amount, ColdError::InvalidAmount);
        if amount > 0 {
            token::burn(
                CpiContext::new(
                    ctx.accounts.token_program.to_account_info(),
                    Burn {
                        mint: ctx.accounts.mint.to_account_info(),
                        from: ctx.accounts.lender_token_account.to_account_info(),
                        authority: ctx.accounts.lender.to_account_info(),
                    },
                ),
                amount,
            )?;
        }
        let cargo_key = ctx.accounts.cargo.key();
        let e = &mut ctx.accounts.enforcement;
        let debt = e.debt_at_seizure;
        e.proceeds = proceeds;
        e.residual_debt = debt.saturating_sub(proceeds);
        e.surplus = proceeds.saturating_sub(debt);
        e.settled_ts = now;
        let (residual, surplus) = (e.residual_debt, e.surplus);
        let c = &mut ctx.accounts.cargo;
        c.loan_amount = residual;
        c.status = STATUS_SETTLED;
        recompute(c);
        emit!(DisposalSettled { cargo: cargo_key, lender: c.lender, proceeds, residual_debt: residual, surplus, ts: now });
        emit!(StatusChanged { cargo: cargo_key, from: STATUS_SEIZED, to: STATUS_SETTLED, ts: now });
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(cargo_id: u64)]
pub struct RegisterCargo<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    #[account(
        init,
        payer = owner,
        space = 8 + Cargo::INIT_SPACE,
        seeds = [b"cargo", owner.key().as_ref(), &cargo_id.to_le_bytes()],
        bump
    )]
    pub cargo: Account<'info, Cargo>,

    #[account(
        init,
        payer = owner,
        seeds = [b"mint", cargo.key().as_ref()],
        bump,
        mint::decimals = 0,
        mint::authority = cargo,
        mint::freeze_authority = cargo,
    )]
    pub mint: Account<'info, Mint>,

    #[account(
        init,
        payer = owner,
        associated_token::mint = mint,
        associated_token::authority = owner,
    )]
    pub owner_token_account: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RecordTemperature<'info> {
    pub oracle: Signer<'info>,

    #[account(mut, has_one = oracle @ ColdError::NotOracle)]
    pub cargo: Account<'info, Cargo>,
}

#[derive(Accounts)]
pub struct PledgeCargo<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub lender: Signer<'info>,

    #[account(mut, has_one = owner, has_one = mint, has_one = loan_mint)]
    pub cargo: Account<'info, Cargo>,

    pub mint: Account<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = owner,
    )]
    pub owner_token_account: Account<'info, TokenAccount>,

    /// 정산용 스테이블코인 (화물 등록 때 정한 것)
    pub loan_mint: Account<'info, Mint>,

    #[account(mut, token::mint = loan_mint, token::authority = lender)]
    pub lender_settle: Account<'info, TokenAccount>,

    #[account(mut, token::mint = loan_mint, token::authority = owner)]
    pub owner_settle: Account<'info, TokenAccount>,

    /// 질권 실행 기록 (질권마다 유예 시계 초기화)
    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + Enforcement::INIT_SPACE,
        seeds = [b"enforcement", cargo.key().as_ref()],
        bump
    )]
    pub enforcement: Account<'info, Enforcement>,

    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RepayLoan<'info> {
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner, has_one = mint, has_one = loan_mint)]
    pub cargo: Account<'info, Cargo>,

    pub mint: Account<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = owner,
    )]
    pub owner_token_account: Account<'info, TokenAccount>,

    pub loan_mint: Account<'info, Mint>,

    #[account(mut, token::mint = loan_mint, token::authority = owner)]
    pub owner_settle: Account<'info, TokenAccount>,

    /// 질권자(대출기관)의 스테이블코인 계정이어야 한다
    #[account(
        mut,
        token::mint = loan_mint,
        constraint = lender_settle.owner == cargo.lender @ ColdError::NotLender
    )]
    pub lender_settle: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ReleaseCargo<'info> {
    pub owner: Signer<'info>,

    #[account(mut, has_one = owner, has_one = mint)]
    pub cargo: Account<'info, Cargo>,

    #[account(mut)]
    pub mint: Account<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = owner,
    )]
    pub owner_token_account: Account<'info, TokenAccount>,

    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct RegisterSensor<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,

    /// 질권 설정 전에만 등록·교체 가능 — 대출 뒤 화주가 자기 키로 바꿔 정상 온도를 주입하는 것을 막는다
    #[account(
        mut,
        has_one = owner,
        seeds = [b"cargo", cargo.owner.as_ref(), &cargo.cargo_id.to_le_bytes()], bump = cargo.bump,
        constraint = cargo.lender == Pubkey::default() @ ColdError::SensorLocked
    )]
    pub cargo: Account<'info, Cargo>,

    #[account(
        init_if_needed,
        payer = owner,
        space = 8 + SensorBinding::INIT_SPACE,
        seeds = [b"sensor", cargo.key().as_ref()],
        bump
    )]
    pub sensor_binding: Account<'info, SensorBinding>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RecordTemperatureSigned<'info> {
    /// 중계자 (수수료만 낸다. 값을 바꿀 권한은 없다)
    pub relayer: Signer<'info>,

    #[account(
        mut,
        address = sensor_binding.cargo @ ColdError::BadSensorSignature,
        constraint = cargo.oracle == sensor_binding.key() @ ColdError::BadSensorSignature,
        seeds = [b"cargo", cargo.owner.as_ref(), &cargo.cargo_id.to_le_bytes()], bump = cargo.bump
    )]
    pub cargo: Account<'info, Cargo>,

    #[account(seeds = [b"sensor", cargo.key().as_ref()], bump = sensor_binding.bump)]
    pub sensor_binding: Account<'info, SensorBinding>,

    /// CHECK: 명령 sysvar (주소로 검증)
    #[account(address = ix_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

/// 화물에 묶인 센서 공개키
#[account]
#[derive(InitSpace)]
pub struct SensorBinding {
    pub cargo: Pubkey,
    pub sensor: Pubkey,
    pub bound_ts: i64,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct StartGrace<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    #[account(seeds = [b"cargo", cargo.owner.as_ref(), &cargo.cargo_id.to_le_bytes()], bump = cargo.bump)]
    pub cargo: Account<'info, Cargo>,

    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + Enforcement::INIT_SPACE,
        seeds = [b"enforcement", cargo.key().as_ref()],
        bump
    )]
    pub enforcement: Account<'info, Enforcement>,

    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SeizeCollateral<'info> {
    /// 수수료·계정 생성비 부담자 (운영자 등 누구나)
    #[account(mut)]
    pub payer: Signer<'info>,
    /// 질권자(대출기관)
    pub lender: Signer<'info>,

    #[account(mut, has_one = mint, seeds = [b"cargo", cargo.owner.as_ref(), &cargo.cargo_id.to_le_bytes()], bump = cargo.bump)]
    pub cargo: Account<'info, Cargo>,

    pub mint: Account<'info, Mint>,

    /// 화주의 화물 토큰 계정 (동결 + 화물 PDA 위임 상태)
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = cargo.owner,
    )]
    pub owner_token_account: Account<'info, TokenAccount>,

    /// 대출기관의 화물 토큰 계정 (ATA 로만 받는다 — 제3자 계정으로 빼돌리기 불가)
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = lender,
    )]
    pub lender_token_account: Account<'info, TokenAccount>,

    #[account(
        init_if_needed,
        payer = payer,
        space = 8 + Enforcement::INIT_SPACE,
        seeds = [b"enforcement", cargo.key().as_ref()],
        bump
    )]
    pub enforcement: Account<'info, Enforcement>,

    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SettleDisposal<'info> {
    pub lender: Signer<'info>,

    #[account(mut, has_one = mint, seeds = [b"cargo", cargo.owner.as_ref(), &cargo.cargo_id.to_le_bytes()], bump = cargo.bump)]
    pub cargo: Account<'info, Cargo>,

    #[account(mut)]
    pub mint: Account<'info, Mint>,

    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = lender,
    )]
    pub lender_token_account: Account<'info, TokenAccount>,

    #[account(
        mut,
        seeds = [b"enforcement", cargo.key().as_ref()],
        bump = enforcement.bump,
        constraint = enforcement.cargo == cargo.key() @ ColdError::NotSeized,
        constraint = enforcement.lender == cargo.lender @ ColdError::NotLender
    )]
    pub enforcement: Account<'info, Enforcement>,

    pub token_program: Program<'info, Token>,
}

/// 화물별 질권 실행 기록 (유예 시계 → 압류 → 처분 정산). 화물 계정 구조를 바꾸지 않으려고 별도 PDA 로 둔다.
#[account]
#[derive(InitSpace)]
pub struct Enforcement {
    pub cargo: Pubkey,
    pub lender: Pubkey,
    /// 유예 시계가 돌고 있는가
    pub active: bool,
    pub grace_since: i64,
    /// 시계 시작 때 대출 잔액 (상환으로 바뀌면 시계 무효)
    pub loan_at_start: u64,
    pub seized_ts: i64,
    pub debt_at_seizure: u64,
    pub collateral_at_seizure: u64,
    pub tokens_seized: u64,
    /// 품온 이탈로 유예 없이 즉시 실행됐는가
    pub immediate: bool,
    pub proceeds: u64,
    pub residual_debt: u64,
    pub surplus: u64,
    pub settled_ts: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Cargo {
    pub owner: Pubkey,
    pub oracle: Pubkey,
    pub mint: Pubkey,
    pub cargo_id: u64,
    #[max_len(32)]
    pub product: String,
    #[max_len(32)]
    pub warehouse: String,
    pub weight_kg: u64,
    pub max_temp_x10: i16,
    pub critical_temp_x10: i16,
    pub tolerance_secs: u32,
    pub appraised_value: u64,
    pub status: u8,
    pub quality_bps: u16,
    pub ltv_bps: u16,
    pub lender: Pubkey,
    pub loan_amount: u64,
    pub margin_call: bool,
    pub reading_count: u32,
    pub last_temp_x10: i16,
    pub peak_temp_x10: i16,
    pub last_ts: i64,
    pub excursion_secs: u32,
    pub log_hash: [u8; 32],
    pub created_ts: i64,
    pub bump: u8,
    /// 품질 수명 점: 온도(0.1℃, 차가운 쪽부터)와 그 온도의 수명(일)
    pub psl_temps_x10: [i16; PSL_POINTS],
    pub psl_days: [u16; PSL_POINTS],
    /// 시연 배속 (1 = 실제)
    pub time_scale: u32,
    /// 대출 정산용 스테이블코인 민트
    pub loan_mint: Pubkey,
    /// 소진된 품질 수명 (10억 = 전부)
    pub life_used_ppb: u64,
}

impl Cargo {
    /// 품목·창고 이름 최대 바이트 (한글 1자 = 3바이트 → 약 10자)
    pub const MAX_TEXT: usize = 32;

    /// 품질 반영 담보가치
    pub fn collateral_value(&self) -> u64 {
        (self.appraised_value as u128 * self.quality_bps as u128 / 10000) as u64
    }

    /// 대출한도 = 담보가치 × LTV
    pub fn loan_limit(&self) -> u64 {
        (self.collateral_value() as u128 * self.ltv_bps as u128 / 10000) as u64
    }
}

#[event]
pub struct Pledged {
    pub cargo: Pubkey,
    pub lender: Pubkey,
    pub loan_amount: u64,
}

#[event]
pub struct Repaid {
    pub cargo: Pubkey,
    pub lender: Pubkey,
    pub amount: u64,
    pub remaining: u64,
}

#[event]
pub struct MarginCall {
    pub cargo: Pubkey,
    pub lender: Pubkey,
    pub loan_amount: u64,
    pub loan_limit: u64,
    pub ts: i64,
}

#[event]
pub struct CargoRegistered {
    pub cargo: Pubkey,
    pub owner: Pubkey,
    pub mint: Pubkey,
    pub weight_kg: u64,
}

#[event]
pub struct TemperatureRecorded {
    pub cargo: Pubkey,
    pub temp_x10: i16,
    pub ts: i64,
    pub data_hash: [u8; 32],
    pub log_hash: [u8; 32],
    pub status: u8,
}

#[event]
pub struct SensorBound {
    pub cargo: Pubkey,
    pub sensor: Pubkey,
    pub ts: i64,
}

#[event]
pub struct GraceStarted {
    pub cargo: Pubkey,
    pub lender: Pubkey,
    pub loan_amount: u64,
    pub loan_limit: u64,
    pub since: i64,
    pub deadline: i64,
}

#[event]
pub struct Seized {
    pub cargo: Pubkey,
    pub lender: Pubkey,
    pub tokens: u64,
    pub debt: u64,
    pub collateral_value: u64,
    pub immediate: bool,
    pub ts: i64,
}

#[event]
pub struct DisposalSettled {
    pub cargo: Pubkey,
    pub lender: Pubkey,
    pub proceeds: u64,
    pub residual_debt: u64,
    pub surplus: u64,
    pub ts: i64,
}

#[event]
pub struct StatusChanged {
    pub cargo: Pubkey,
    pub from: u8,
    pub to: u8,
    pub ts: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    // 지방어(청어, Torry/FAO "좋음" 기준): -28.9℃ 6개월, -20.6℃ 3개월, -9.4℃ 1개월
    const T: [i16; 3] = [-289, -206, -94];
    const D: [u16; 3] = [180, 90, 30];
    fn days(t: i16) -> f64 {
        psl_secs(&T, &D, t) / 86_400.0
    }

    #[test]
    fn hits_points() {
        for i in 0..3 {
            assert!((days(T[i]) - D[i] as f64).abs() < 1e-6);
        }
    }

    #[test]
    fn warmer_is_shorter_and_extrapolates() {
        assert!(days(-200) > days(-150) && days(-150) > days(-120) && days(-120) > days(-50));
        assert!(days(-50) < 30.0); // -5℃ 는 -9.4℃ 보다 짧다
        assert_eq!(days(-400), days(-289)); // 아주 차가우면 고정
        // -18℃ 는 -20.6℃(90일)와 -9.4℃(30일) 사이 → 약 70일
        let d18 = days(-180);
        assert!(d18 > 65.0 && d18 < 75.0, "{d18}");
    }

    // ── 질권 실행 조건 ──
    const NOW: i64 = 1_800_000_000;
    fn seize(status: u8, mc: bool, active: bool, since: i64, loan_at: u64, loan: u64, scale: u32) -> bool {
        can_seize(status, true, mc, active, since, loan_at, loan, NOW, scale)
    }

    #[test]
    fn seize_rejects_healthy_or_unpledged() {
        assert!(!seize(STATUS_NORMAL, false, true, NOW - GRACE_SECS * 2, 100, 100, 1));
        assert!(!can_seize(STATUS_BREACH, false, true, true, 0, 100, 100, NOW, 1));
        assert!(!seize(STATUS_RELEASED, true, true, 0, 100, 100, 1));
        assert!(!seize(STATUS_SEIZED, true, true, 0, 100, 100, 1));
    }

    #[test]
    fn seize_waits_for_grace() {
        // 주의(50%)로 보충 요청 → 유예 중엔 거부, 지나면 허용
        assert!(!seize(STATUS_WARNING, true, false, 0, 0, 100, 1));
        assert!(!seize(STATUS_WARNING, true, true, NOW - GRACE_SECS + 1, 100, 100, 1));
        assert!(seize(STATUS_WARNING, true, true, NOW - GRACE_SECS, 100, 100, 1));
    }

    #[test]
    fn grace_scales_for_demo() {
        // 1초 = 30분 배속이면 48시간 유예 = 96초
        assert!(!seize(STATUS_WARNING, true, true, NOW - 95, 100, 100, 1800));
        assert!(seize(STATUS_WARNING, true, true, NOW - 96, 100, 100, 1800));
    }

    #[test]
    fn repayment_invalidates_old_clock() {
        // 일부 상환으로 잔액이 바뀌었으면 옛 시계로는 실행 불가
        assert!(!seize(STATUS_WARNING, true, true, NOW - GRACE_SECS * 3, 100, 80, 1));
    }

    #[test]
    fn breach_is_immediate() {
        // 품온 이탈(담보인정 0%)은 부패 위험 → 유예 없이 즉시
        assert!(seize(STATUS_BREACH, true, false, 0, 0, 100, 1));
    }

    #[test]
    fn margin_call_math() {
        let mut c = Cargo {
            owner: Pubkey::default(), oracle: Pubkey::default(), mint: Pubkey::default(), cargo_id: 1,
            product: String::new(), warehouse: String::new(), weight_kg: 1000, max_temp_x10: -180,
            critical_temp_x10: -120, tolerance_secs: 3600, appraised_value: 10_000_000, status: STATUS_NORMAL,
            quality_bps: 0, ltv_bps: 0, lender: Pubkey::new_unique(), loan_amount: 5_600_000, margin_call: false,
            reading_count: 1, last_temp_x10: -200, peak_temp_x10: -200, last_ts: 0, excursion_secs: 0,
            log_hash: [0; 32], created_ts: 0, bump: 0, psl_temps_x10: T, psl_days: D, time_scale: 1,
            loan_mint: Pubkey::default(), life_used_ppb: 0,
        };
        recompute(&mut c);
        assert_eq!(c.loan_limit(), 7_000_000);
        assert!(!c.margin_call);
        c.status = STATUS_WARNING; // 50% → 한도 500만 < 잔액 560만
        recompute(&mut c);
        assert!(c.margin_call);
        c.status = STATUS_SEIZED; // 압류 후엔 보충 요청 없음
        recompute(&mut c);
        assert!(!c.margin_call && c.ltv_bps == 0);
    }

    // ── 센서 서명 명령 파싱 ──
    fn ed_ix(pk: &[u8; 32], msg: &[u8], ix_idx: u16) -> Vec<u8> {
        let pk_off = 16u16;
        let sig_off = pk_off + 32;
        let msg_off = sig_off + 64;
        let mut d = vec![1u8, 0];
        for v in [sig_off, ix_idx, pk_off, ix_idx, msg_off, msg.len() as u16, ix_idx] {
            d.extend_from_slice(&v.to_le_bytes());
        }
        d.extend_from_slice(pk);
        d.extend_from_slice(&[7u8; 64]);
        d.extend_from_slice(msg);
        d
    }

    #[test]
    fn sensor_sig_matches_only_exact_values() {
        let cargo = Pubkey::new_unique();
        let pk = Pubkey::new_unique().to_bytes();
        let msg = sensor_message(&cargo, -180, 1_800_000_000, &[9; 32]);
        assert!(ed25519_ix_matches(&ed_ix(&pk, &msg, u16::MAX), &pk, &msg));
        // 다른 센서 키
        assert!(!ed25519_ix_matches(&ed_ix(&pk, &msg, u16::MAX), &Pubkey::new_unique().to_bytes(), &msg));
        // 중계자가 온도를 바꿈 (-18.0 → -20.0)
        let forged = sensor_message(&cargo, -200, 1_800_000_000, &[9; 32]);
        assert!(!ed25519_ix_matches(&ed_ix(&pk, &msg, u16::MAX), &pk, &forged));
        // 다른 화물로 재사용
        let other = sensor_message(&Pubkey::new_unique(), -180, 1_800_000_000, &[9; 32]);
        assert!(!ed25519_ix_matches(&ed_ix(&pk, &msg, u16::MAX), &pk, &other));
        // 다른 명령의 데이터를 가리키는 오프셋
        assert!(!ed25519_ix_matches(&ed_ix(&pk, &msg, 0), &pk, &msg));
        // 서명 2개·잘린 데이터
        let mut two = ed_ix(&pk, &msg, u16::MAX);
        two[0] = 2;
        assert!(!ed25519_ix_matches(&two, &pk, &msg));
        assert!(!ed25519_ix_matches(&ed_ix(&pk, &msg, u16::MAX)[..40], &pk, &msg));
        // 패딩 바이트 비정상
        let mut pad = ed_ix(&pk, &msg, u16::MAX);
        pad[1] = 1;
        assert!(!ed25519_ix_matches(&pad, &pk, &msg));
        // 공개키 오프셋이 헤더 안을 가리킴
        let mut hdr = ed_ix(&pk, &msg, u16::MAX);
        hdr[6] = 2;
        hdr[7] = 0;
        assert!(!ed25519_ix_matches(&hdr, &pk, &msg));
    }

    #[test]
    fn grace_math_saturates() {
        // 극단값에서도 넘침 없이 판정
        assert!(!can_seize(STATUS_WARNING, true, true, true, i64::MAX, 1, 1, i64::MIN, u32::MAX));
        assert!(can_seize(STATUS_WARNING, true, true, true, i64::MIN, 1, 1, i64::MAX, u32::MAX));
    }

    #[test]
    fn ttt_is_additive() {
        let used = (psl_secs(&T, &D, -180) / 2.0) / psl_secs(&T, &D, -180)
            + (psl_secs(&T, &D, -120) / 2.0) / psl_secs(&T, &D, -120);
        assert!((used - 1.0).abs() < 1e-9);
    }
}

#[error_code]
pub enum ColdError {
    #[msg("이름이 너무 깁니다 (최대 32바이트)")]
    TextTooLong,
    #[msg("중량은 0보다 커야 합니다")]
    InvalidWeight,
    #[msg("한계 온도는 기준 온도보다 높아야 합니다")]
    InvalidThreshold,
    #[msg("등록된 센서(오라클)만 기록할 수 있습니다")]
    NotOracle,
    #[msg("이전 기록보다 오래된 시각입니다")]
    StaleReading,
    #[msg("센서 시각이 너무 미래입니다")]
    FutureReading,
    #[msg("이미 출고된 화물입니다")]
    AlreadyReleased,
    #[msg("품온 이탈 화물은 새로 담보로 잡을 수 없습니다")]
    CargoBreached,
    #[msg("이미 질권이 설정된 화물입니다 (이중담보 불가)")]
    AlreadyPledged,
    #[msg("대출 금액이 현재 대출한도를 넘습니다")]
    OverLoanLimit,
    #[msg("질권이 설정된 화물은 출고할 수 없습니다 (상환 먼저)")]
    StillPledged,
    #[msg("해당 대출기관만 상환을 확인할 수 있습니다")]
    NotLender,
    #[msg("저장 수명 값이 잘못됐습니다 (모두 0보다 크고, 차가울수록 길어야 함)")]
    InvalidPsl,
    #[msg("질권이 설정되지 않은 화물입니다")]
    NotPledged,
    #[msg("상환 금액이 잘못됐습니다 (0보다 크고 대출 잔액 이하)")]
    InvalidAmount,
    #[msg("담보 보충 요청 상태가 아닙니다")]
    NoMarginCall,
    #[msg("아직 질권을 실행할 수 없습니다 (유예기간 중이거나 보충 요청 해소됨)")]
    NotSeizable,
    #[msg("질권 설정 때 위임 승인이 없는 화물입니다 (이전 버전 질권)")]
    NoDelegate,
    #[msg("이미 압류된 화물입니다")]
    AlreadySeized,
    #[msg("압류 상태가 아닙니다")]
    NotSeized,
    #[msg("센서 서명이 없거나 맞지 않습니다 (등록된 센서가 이 값에 서명하지 않음)")]
    BadSensorSignature,
    #[msg("질권이 설정된 화물은 센서를 등록·교체할 수 없습니다")]
    SensorLocked,
}
