//! cold_rwa — 냉동 화물 품온 증명 RWA 프로그램
//!
//! 흐름
//! 1. register_cargo   : 창고에 입고된 냉동 화물을 등록하고, 1kg = 토큰 1개로 발행한다.
//! 2. record_temperature: 센서(오라클)가 품온을 기록한다. 원본은 서버에, 체인에는 해시 체인만 남긴다.
//!                        기준을 벗어나면 상태(정상→주의→이탈)와 담보인정비율(LTV)이 자동으로 바뀐다.
//! 3. pledge_cargo     : 소유자와 대출기관이 함께 서명해 질권을 설정한다. 토큰 계정을 동결해
//!                        같은 물량을 다른 곳에 또 담보로 잡을 수 없게 한다(이중담보 방지).
//! 4. repay_loan       : 대출기관이 상환을 확인하면 동결을 푼다.
//! 5. release_cargo    : 출고 시 소유자가 토큰 전량을 소각하고 화물을 '출고' 상태로 닫는다.
//!
//! 담보가치 = 감정가 × 품질계수(quality_bps) / 대출한도 = 담보가치 × LTV
//! 품질계수: 정상 100% → 주의(누적 이탈 시간에 비례해 최대 30% 차감) → 이탈 50%(B급 처분가 가정)
//! 대출 잔액이 대출한도를 넘으면 margin_call(담보 보충 요청)이 켜진다.
//!
//! 온도는 0.1℃ 단위 정수(temp_x10). 예: -18.0℃ → -180

use anchor_lang::prelude::*;
use anchor_lang::solana_program::hash::hashv;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Burn, FreezeAccount, Mint, MintTo, ThawAccount, Token, TokenAccount};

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

/// 품질계수(bps)
pub const QUALITY_FULL_BPS: u16 = 10000;
pub const QUALITY_WARNING_MAX_CUT_BPS: u16 = 3000;
pub const QUALITY_BREACH_BPS: u16 = 5000;

/// 상태·품질·LTV·담보 보충 요청을 한 번에 다시 계산
fn recompute(c: &mut Cargo) {
    c.quality_bps = match c.status {
        STATUS_NORMAL => QUALITY_FULL_BPS,
        STATUS_WARNING => {
            let cut = if c.tolerance_secs == 0 {
                QUALITY_WARNING_MAX_CUT_BPS as u64
            } else {
                (c.excursion_secs as u64 * QUALITY_WARNING_MAX_CUT_BPS as u64 / c.tolerance_secs as u64)
                    .min(QUALITY_WARNING_MAX_CUT_BPS as u64)
            };
            QUALITY_FULL_BPS - cut as u16
        }
        STATUS_BREACH => QUALITY_BREACH_BPS,
        _ => 0,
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
    ) -> Result<()> {
        require!(product.len() <= Cargo::MAX_TEXT, ColdError::TextTooLong);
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

        // 직전 기록 이후 기준 초과 시간 누적 (첫 기록은 누적 없음)
        if c.reading_count > 0 && temp_x10 > c.max_temp_x10 {
            let dt = (ts - c.last_ts).clamp(0, u32::MAX as i64) as u32;
            c.excursion_secs = c.excursion_secs.saturating_add(dt);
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

    /// 상환 확인: 대출기관 서명으로 질권 해제 + 토큰 동결 해제
    pub fn repay_loan(ctx: Context<RepayLoan>) -> Result<()> {
        let c = &ctx.accounts.cargo;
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
        let cargo_key = ctx.accounts.cargo.key();
        let c = &mut ctx.accounts.cargo;
        let lender = c.lender;
        c.lender = Pubkey::default();
        c.loan_amount = 0;
        recompute(c);
        emit!(Repaid { cargo: cargo_key, lender });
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

    #[account(mut, has_one = owner, has_one = mint)]
    pub cargo: Account<'info, Cargo>,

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
pub struct RepayLoan<'info> {
    pub lender: Signer<'info>,

    #[account(mut, has_one = lender @ ColdError::NotLender, has_one = mint)]
    pub cargo: Account<'info, Cargo>,

    pub mint: Account<'info, Mint>,

    /// 소유자 토큰 계정 (cargo.owner 기준으로 검증)
    #[account(
        mut,
        associated_token::mint = mint,
        associated_token::authority = cargo.owner,
    )]
    pub owner_token_account: Account<'info, TokenAccount>,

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
}
