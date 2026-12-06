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

use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hashv;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, FreezeAccount, Mint, MintTo, ThawAccount, Token, TokenAccount, Transfer};

declare_id!("GYxERZ4CuAsnPLNXuZovmf6iPaCj6cgctB3tnFpEwHcC");

pub const STATUS_NORMAL: u8 = 0;
pub const STATUS_WARNING: u8 = 1;
pub const STATUS_BREACH: u8 = 2;
pub const STATUS_RELEASED: u8 = 3;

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
    c.margin_call = c.lender != Pubkey::default() && c.loan_amount > c.loan_limit();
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
        let now = Clock::get()?.unix_timestamp;
        let cargo_key = ctx.accounts.cargo.key();
        let c = &mut ctx.accounts.cargo;
        require!(c.status != STATUS_RELEASED, ColdError::AlreadyReleased);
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
        require!(c.status != STATUS_RELEASED, ColdError::AlreadyReleased);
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

    pub token_program: Program<'info, Token>,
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
}
