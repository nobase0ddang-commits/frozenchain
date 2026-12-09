// 냉동 화물 RWA 서버
// - 센서(또는 시뮬레이터)에서 온도를 받아 원본은 data/ 에 저장하고, 해시를 솔라나에 기록
// - 대시보드용 API 제공 + web/dist 정적 파일 서빙
//
// 환경변수
//   RPC_URL     기본 http://127.0.0.1:8899 (devnet: https://api.devnet.solana.com)
//   KEYPAIR     운영자(소유자 겸 센서) 키 파일, 기본 ~/.config/solana/id.json
//   PORT        기본 8787
//   SIM_SECS    시뮬레이터 기록 간격(초), 기본 5

import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Ed25519Program, SYSVAR_INSTRUCTIONS_PUBKEY } from "@solana/web3.js";
import {
  getAssociatedTokenAddressSync,
  createMint,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  getAccount,
} from "@solana/spl-token";

const { AnchorProvider, Program, Wallet, BN } = anchor;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
const KEYPAIR = process.env.KEYPAIR || path.join(os.homedir(), ".config/solana/id.json");
const PORT = Number(process.env.PORT || 8787);
const SIM_SECS = Number(process.env.SIM_SECS || 5);
const DATA_DIR = path.join(__dirname, "data");
const IDL_PATH = path.join(__dirname, "..", "target", "idl", "cold_rwa.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

// 공개 RPC 의 429(요청 과다) 등 일시 오류로 프로세스가 죽지 않게
process.on("unhandledRejection", (e) => console.error("[unhandled]", e?.message || e));
process.on("uncaughtException", (e) => console.error("[uncaught]", e?.message || e));

const operator = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR, "utf8"))));
// 연결을 재사용(keep-alive)해서 공개 RPC 의 "연결 수 제한(429)"에 덜 걸리게
const connection = new Connection(RPC_URL, {
  commitment: "confirmed",
  httpAgent: RPC_URL.startsWith("https")
    ? new https.Agent({ keepAlive: true, maxSockets: 6 })
    : new http.Agent({ keepAlive: true, maxSockets: 6 }),
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 429(요청 과다)면 잠깐 쉬었다가 다시 시도
async function withRetry(fn, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const msg = String(e?.message || e);
      if (i < tries - 1 && /429|Too Many|rate limit|blockhash/i.test(msg)) {
        await sleep(1500 * (i + 1));
        continue;
      }
      throw e;
    }
  }
}
const provider = new AnchorProvider(connection, new Wallet(operator), { commitment: "confirmed" });
// 거래 확인을 웹소켓 구독 대신 1초 간격 조회로 (공개 RPC 에서 웹소켓 재접속이 연결 제한(429)을 키우므로)
provider.sendAndConfirm = async (tx, signers = [], _opts) => {
  const { blockhash } = await withRetry(() => connection.getLatestBlockhash("confirmed"));
  tx.recentBlockhash = blockhash;
  tx.feePayer = operator.publicKey;
  tx.sign(operator, ...signers);
  const sig = await connection.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  try {
    for (let i = 0; i < 45; i++) {
      await sleep(1000);
      const st = (await withRetry(() => connection.getSignatureStatuses([sig]))).value[0];
      if (st?.err) {
        const e = new Error(`거래 실패: ${JSON.stringify(st.err)}`);
        e.logs = (await connection.getTransaction(sig, { maxSupportedTransactionVersion: 0 }).catch(() => null))?.meta?.logMessages;
        e.txFailed = true;
        throw e;
      }
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
    }
    throw new Error("거래 확인 시간 초과");
  } catch (e) {
    // 확인 단계(429·시간 초과)에서 실패해도 거래는 이미 체인에 들어갔을 수 있으므로 서명을 함께 넘긴다
    e.sig = sig;
    throw e;
  }
};
const idl = JSON.parse(fs.readFileSync(IDL_PATH, "utf8"));
const program = new Program(idl, provider);

const STATUS = ["정상", "주의", "이탈", "출고", "압류", "처분 정산"];
// ───────── 센서 서명 (Ed25519) ─────────
// 시연용 센서 기기 키. 실제로는 ESP32 보안칩(예: ATECC608) 안에 있고 서버는 갖지 않는다.
// 서버는 '중계자'로서 수수료만 내고, 체인이 센서 서명을 검증한다.
const SENSOR_PATH = path.join(__dirname, "sensor.json");
if (!fs.existsSync(SENSOR_PATH)) fs.writeFileSync(SENSOR_PATH, JSON.stringify([...Keypair.generate().secretKey]));
const sensorKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(SENSOR_PATH, "utf8"))));
const SENSOR_DOMAIN = Buffer.from("FROZENCHAIN/reading/v1");
const sensorPda = (cargo) => PublicKey.findProgramAddressSync([Buffer.from("sensor"), new PublicKey(cargo).toBuffer()], program.programId)[0];
function sensorMessage(cargo, tempX10, ts, dataHash) {
  const t = Buffer.alloc(2);
  t.writeInt16LE(tempX10);
  const s = Buffer.alloc(8);
  s.writeBigInt64LE(BigInt(ts));
  return Buffer.concat([SENSOR_DOMAIN, new PublicKey(cargo).toBuffer(), t, s, dataHash]);
}
async function registerSensor(cargo) {
  return withRetry(() => program.methods
    .registerSensor(sensorKp.publicKey)
    .accountsPartial({ owner: operator.publicKey, cargo: new PublicKey(cargo), sensorBinding: sensorPda(cargo) })
    .rpc());
}
// 질권 실행 (programs/cold_rwa: GRACE_SECS, Enforcement PDA)
const GRACE_SECS = 48 * 3600;
const enfPda = (cargo) => PublicKey.findProgramAddressSync([Buffer.from("enforcement"), new PublicKey(cargo).toBuffer()], program.programId)[0];
const num = (x) => Number(x.toString());
// 체인의 can_seize 와 같은 판정 (화면 표시용 — 최종 판정은 체인이 한다)
function enforcementJson(c, e) {
  const now = Math.floor(Date.now() / 1000);
  const scale = Math.max(1, c.timeScale);
  const active = !!e?.active && e.loanAtStart != null && num(e.loanAtStart) === c.loanAmountMicro;
  const since = e ? num(e.graceSince) : 0;
  const deadline = active ? since + Math.ceil(GRACE_SECS / scale) : null;
  const seizable = c.pledged && c.marginCall && c.status < 3 && (c.status === 2 || (active && now >= deadline));
  if (!e && !c.marginCall) return null;
  return {
    graceActive: active,
    graceSince: active ? since : null,
    graceDeadline: deadline,
    graceSecsLeft: active ? Math.max(0, deadline - now) : null,
    graceHoursReal: GRACE_SECS / 3600,
    seizable,
    immediate: c.status === 2,
    seizedTs: e && num(e.seizedTs) ? num(e.seizedTs) : null,
    debtAtSeizure: e ? fromMicro(e.debtAtSeizure) : null,
    collateralAtSeizure: e ? fromMicro(e.collateralAtSeizure) : null,
    tokensSeized: e ? num(e.tokensSeized) : null,
    wasImmediate: !!e?.immediate,
    proceeds: e && num(e.settledTs) ? fromMicro(e.proceeds) : null,
    residualDebt: e && num(e.settledTs) ? fromMicro(e.residualDebt) : null,
    surplus: e && num(e.settledTs) ? fromMicro(e.surplus) : null,
    settledTs: e && num(e.settledTs) ? num(e.settledTs) : null,
  };
}

// 데모용 대출기관 지갑 2개 (서로 다른 금융사). 서명 수수료는 운영자가 내므로 SOL 불필요
//   A: server/lender.json      → "A저축은행"
//   B: server/lender_b.json    → "B캐피탈" (이중담보 시도용)
const LENDERS = {
  A: { file: "lender.json", name: "A저축은행" },
  B: { file: "lender_b.json", name: "B캐피탈" },
};
const lenderKeys = {};
function ensureLender(id = "A") {
  if (lenderKeys[id]) return lenderKeys[id];
  const p = path.join(__dirname, LENDERS[id].file);
  if (!fs.existsSync(p)) fs.writeFileSync(p, JSON.stringify([...Keypair.generate().secretKey]));
  lenderKeys[id] = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
  return lenderKeys[id];
}
function lenderName(pk) {
  for (const id of Object.keys(LENDERS)) if (ensureLender(id).publicKey.equals(pk)) return LENDERS[id].name;
  return "외부 대출기관";
}

// ───────── 정산용 테스트 스테이블코인 (devnet "테스트 USDC", 소수 6자리) ─────────
// 실제 USDC 가 아니라 이 데모가 발행한 같은 규격의 SPL 토큰. 감정가 입력(원)은 고정 환율로 환산
const KRW_PER_USD = Number(process.env.KRW_PER_USD || 1400);
const USDC_DECIMALS = 6;
const USDC_MINT_PATH = path.join(__dirname, "usdc_mint.json");
const toMicro = (usd) => Math.round(Number(usd) * 10 ** USDC_DECIMALS);
const fromMicro = (m) => Math.round(Number(m.toString()) / 10 ** (USDC_DECIMALS - 2)) / 100;

let usdcMint = null; // PublicKey
async function ensureUsdc() {
  if (!fs.existsSync(USDC_MINT_PATH)) fs.writeFileSync(USDC_MINT_PATH, JSON.stringify([...Keypair.generate().secretKey]));
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(USDC_MINT_PATH, "utf8"))));
  const info = await connection.getAccountInfo(kp.publicKey);
  if (!info) {
    await createMint(connection, operator, operator.publicKey, null, USDC_DECIMALS, kp);
    console.log("테스트 USDC 민트 생성", kp.publicKey.toBase58());
  }
  usdcMint = kp.publicKey;
  // 지갑(ATA) 만들고 대출기관 잔고 채우기 (수수료·임대료는 운영자 부담)
  for (const id of Object.keys(LENDERS)) {
    const acct = await getOrCreateAssociatedTokenAccount(connection, operator, usdcMint, ensureLender(id).publicKey);
    if (Number(acct.amount) < toMicro(100000)) {
      await mintTo(connection, operator, usdcMint, acct.address, operator, toMicro(1000000));
    }
  }
  await getOrCreateAssociatedTokenAccount(connection, operator, usdcMint, operator.publicKey);
}
const usdcAta = (owner) => getAssociatedTokenAddressSync(usdcMint, owner);
async function usdcBalance(owner) {
  try {
    return fromMicro((await getAccount(connection, usdcAta(owner))).amount);
  } catch {
    return 0;
  }
}

// ───────── 원본 기록 저장 ─────────
const fileOf = (cargo) => path.join(DATA_DIR, `${cargo}.jsonl`);
function readLog(cargo) {
  const f = fileOf(cargo);
  if (!fs.existsSync(f)) return [];
  return fs
    .readFileSync(f, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}
// 파일 끝에서 최근 n건만 읽음 (화면용. 전체 원본은 수만 건이라 매번 읽으면 느림)
function readLogTail(cargo, n = 150) {
  const f = fileOf(cargo);
  if (!fs.existsSync(f)) return [];
  const size = fs.statSync(f).size;
  const len = Math.min(size, n * 700);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(f, "r");
  try {
    fs.readSync(fd, buf, 0, len, size - len);
  } finally {
    fs.closeSync(fd);
  }
  const lines = buf.toString("utf8").split("\n").filter(Boolean);
  if (len < size) lines.shift(); // 잘린 첫 줄 버림
  return lines.slice(-n).map((l) => JSON.parse(l));
}
function appendLog(cargo, row) {
  fs.appendFileSync(fileOf(cargo), JSON.stringify(row) + "\n");
}
// 보내기 직전 기록을 따로 적어 둔다(선기록). 보내는 도중 서버가 꺼져도, 재시작 때 체인과 대조해 되살린다
const pendingOf = (cargo) => fileOf(cargo) + ".pending";

// ───────── 화물 주소 목록 (서버가 기억) ─────────
const REG_PATH = path.join(DATA_DIR, "cargos.json");
const registry = new Set(fs.existsSync(REG_PATH) ? JSON.parse(fs.readFileSync(REG_PATH, "utf8")) : []);
function saveRegistry() {
  fs.writeFileSync(REG_PATH, JSON.stringify([...registry]));
}
async function loadRegistered() {
  const keys = [...registry].map((a) => new PublicKey(a));
  const out = [];
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const infos = await withRetry(() => connection.getMultipleAccountsInfo(chunk));
    infos.forEach((info, j) => {
      if (!info || info.data.length !== CARGO_SIZE) return; // 없거나 예전 구조
      try {
        out.push({ publicKey: chunk[j], account: program.coder.accounts.decode("cargo", info.data) });
      } catch {
        /* 예전 구조 */
      }
    });
  }
  return out;
}

// 체인과 같은 방식으로 해시 체인 계산
function chainStep(prev, tempX10, ts, dataHash) {
  const t = Buffer.alloc(2);
  t.writeInt16LE(tempX10);
  const s = Buffer.alloc(8);
  s.writeBigInt64LE(BigInt(ts));
  return crypto.createHash("sha256").update(Buffer.concat([prev, t, s, dataHash])).digest();
}

// ───────── 품질 수명 (체인과 같은 계산) ─────────
// 품목별 온도-수명 점: Torry Research Station 자료(FAO 수록), 내장 제거, 품질 "좋음" 유지 기간
//   https://www.fao.org/4/x5907e/x5907e01.htm
const FISH_PRESETS = {
  fatty: { name: "지방어 (고등어·청어)", temps: [-289, -206, -94], days: [180, 90, 30] },
  lean: { name: "흰살생선 (대구·명태)", temps: [-289, -206, -94], days: [240, 120, 30] },
};
// 시연 배속 기본: 1초 = 6시간
const DEMO_TIME_SCALE = 21600;
// 화물 계정 크기 (programs/cold_rwa Cargo 구조: 8 + INIT_SPACE)
const CARGO_SIZE = Number(process.env.CARGO_SIZE || 371);

function pslDays(temps, days, tX10) {
  const x = temps.map(Number);
  const y = days.map((d) => Math.log(Math.max(1, d)));
  if (tX10 <= x[0]) return Math.exp(y[0]);
  let i = 0;
  while (i + 2 < x.length && tX10 > x[i + 1]) i++;
  return Math.exp(y[i] + ((y[i + 1] - y[i]) * (tX10 - x[i])) / (x[i + 1] - x[i]));
}

// ───────── 체인 계정 → JSON ─────────
function cargoJson(pubkey, a) {
  const value = Number(a.appraisedValue.toString());
  const collateral = Math.floor((value * a.qualityBps) / 10000);
  const pledged = !a.lender.equals(PublicKey.default);
  const temps = a.pslTempsX10;
  const days = a.pslDays;
  const used = Number(a.lifeUsedPpb.toString()) / 1e9;
  const d18 = pslDays(temps, days, -180);
  const nowT = a.readingCount > 0 ? a.lastTempX10 : -180;
  return {
    pslPoints: temps.map((t, i) => ({ tempC: t / 10, days: days[i] })),
    timeScale: a.timeScale,
    lifeUsedPct: Math.round(used * 1000) / 10,
    remainingDays18: Math.round((1 - used) * d18 * 10) / 10,
    pslDays18: Math.round(d18 * 10) / 10,
    pslDaysNow: Math.round(pslDays(temps, days, nowT) * 10) / 10,
    // 지금 온도에서 수명이 -18℃ 대비 몇 배 빨리 줄어드나
    speedVs18: Math.round((d18 / pslDays(temps, days, nowT)) * 10) / 10,
    address: pubkey.toBase58(),
    owner: a.owner.toBase58(),
    oracle: a.oracle.toBase58(),
    sensorSigned: a.oracle.equals(sensorPda(pubkey)),
    sensor: a.oracle.equals(sensorPda(pubkey)) ? sensorKp.publicKey.toBase58() : null,
    mint: a.mint.toBase58(),
    cargoId: a.cargoId.toString(),
    product: a.product,
    warehouse: a.warehouse,
    weightKg: Number(a.weightKg.toString()),
    maxTempC: a.maxTempX10 / 10,
    criticalTempC: a.criticalTempX10 / 10,
    toleranceSecs: a.toleranceSecs,
    // 금액은 모두 테스트 USDC 단위(체인에는 소수 6자리 정수로 저장)
    appraisedValue: fromMicro(value),
    status: a.status,
    statusName: STATUS[a.status] ?? "?",
    qualityBps: a.qualityBps,
    collateralValue: fromMicro(collateral),
    ltvBps: a.ltvBps,
    loanLimit: fromMicro(Math.floor((collateral * a.ltvBps) / 10000)),
    loanLimitMicro: Math.floor((collateral * a.ltvBps) / 10000),
    pledged,
    lender: pledged ? a.lender.toBase58() : null,
    lenderName: pledged ? lenderName(a.lender) : null,
    loanAmount: fromMicro(a.loanAmount),
    loanAmountMicro: Number(a.loanAmount.toString()),
    loanMint: a.loanMint.toBase58(),
    krwPerUsd: KRW_PER_USD,
    marginCall: a.marginCall,
    readingCount: a.readingCount,
    lastTempC: a.readingCount > 0 ? a.lastTempX10 / 10 : null,
    peakTempC: a.readingCount > 0 ? a.peakTempX10 / 10 : null,
    lastTs: Number(a.lastTs.toString()),
    excursionSecs: a.excursionSecs,
    logHash: Buffer.from(a.logHash).toString("hex"),
    createdTs: Number(a.createdTs.toString()),
  };
}

// 공개 RPC 429 방지용 짧은 캐시 (쓰기 요청이 오면 비움)
const CACHE_MS = Number(process.env.CACHE_MS || 4000);
const cache = new Map();
// 마지막으로 성공한 값: 공개 RPC 가 429 로 막혀도 화면이 비지 않게 이 값을 대신 준다
const lastGood = new Map();
async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.p;
  const p = fn().then((v) => (lastGood.set(key, v), v)).catch((e) => {
    cache.delete(key);
    if (lastGood.has(key)) return lastGood.get(key);
    throw e;
  });
  cache.set(key, { t: Date.now(), p });
  return p;
}
const clearCache = () => cache.clear();

async function fetchCargo(address) {
  return cached(`one:${address}`, async () => {
    const pk = new PublicKey(address);
    const [a, e] = await Promise.all([
      program.account.cargo.fetch(pk),
      program.account.enforcement.fetchNullable(enfPda(pk)).catch(() => null),
    ]);
    const c = cargoJson(pk, a);
    c.enforcement = enforcementJson(c, e);
    c.enforcementPda = enfPda(pk).toBase58();
    return c;
  });
}

// 담보 보충 요청이 켜진 질권 화물은 유예 시계를 자동으로 시작 (체인 조건이 참일 때만 성공)
const graceStarted = new Set();
async function autoGrace(cargo) {
  try {
    const a = await program.account.cargo.fetch(new PublicKey(cargo));
    if (!a.marginCall || a.lender.equals(PublicKey.default) || a.status >= 3) return;
    const key = `${cargo}:${a.loanAmount.toString()}`;
    if (graceStarted.has(key)) return;
    graceStarted.add(key);
    const sig = await startGrace(cargo);
    addEvent(cargo, "grace", `담보 보충 유예 시작 · ${GRACE_SECS / 3600}시간 안에 보충하지 않으면 질권 실행 가능`, sig);
    clearCache();
  } catch (e) {
    console.error(`[grace] ${cargo.slice(0, 6)}`, e.message);
  }
}
function startGrace(cargo) {
  return withRetry(() => program.methods
    .startGrace()
    .accountsPartial({ payer: operator.publicKey, cargo: new PublicKey(cargo), enforcement: enfPda(cargo) })
    .rpc());
}

// ───────── 온도 기록 (화물마다 순서대로) ─────────
const queues = new Map();
function enqueue(cargo, job) {
  const prev = queues.get(cargo) || Promise.resolve();
  const next = prev.catch(() => {}).then(job);
  queues.set(cargo, next);
  return next;
}

let stopping = false;
async function recordReading(cargo, tempC, sensorId = "sim") {
  if (stopping) throw new Error("서버 종료 중");
  return enqueue(cargo, async () => {
    if (stopping) throw new Error("서버 종료 중");
    const onchain = await program.account.cargo.fetch(new PublicKey(cargo));
    if (!reconcilePending(cargo, onchain)) throw new Error("이전 기록 체인 확정 대기 중");
    let ts = Math.floor(Date.now() / 1000);
    const lastTs = Number(onchain.lastTs.toString());
    if (ts <= lastTs) ts = lastTs + 1;
    const tempX10 = Math.round(tempC * 10);
    const raw = { cargo, sensorId, tempC: tempX10 / 10, ts };
    const rawStr = JSON.stringify(raw);
    const dataHash = crypto.createHash("sha256").update(rawStr).digest();

    const logHash = chainStep(Buffer.from(onchain.logHash), tempX10, ts, dataHash);
    // 체인과 같은 계산으로 이 기록 뒤의 소진 수명(%)을 함께 저장 (그래프용)
    let usedPpb = Number(onchain.lifeUsedPpb.toString());
    if (onchain.readingCount > 0) {
      const tAvg = Math.trunc((onchain.lastTempX10 + tempX10) / 2);
      const eff = (ts - lastTs) * onchain.timeScale;
      usedPpb = Math.min(1e9, usedPpb + Math.floor((eff / (pslDays(onchain.pslTempsX10, onchain.pslDays, tAvg) * 86400)) * 1e9));
    }
    const row = {
      raw: rawStr,
      tempX10,
      ts,
      dataHash: dataHash.toString("hex"),
      logHash: logHash.toString("hex"),
      sig: null,
      lifeLeftPct: Math.round((1 - usedPpb / 1e9) * 1000) / 10,
    };
    fs.writeFileSync(pendingOf(cargo), JSON.stringify({ ...row, prevCount: onchain.readingCount, prevLogHash: Buffer.from(onchain.logHash).toString("hex") }));
    // 같은 기록을 다시 보내도 체인이 막는다(ts 는 반드시 증가). 실패처럼 보여도 체인에 들어갔으면
    // 원본을 꼭 저장해야 해시 체인이 끊기지 않는다 → 실패 시 체인 상태를 다시 읽어 확인
    let sig;
    for (let i = 0; ; i++) {
      try {
        if (onchain.oracle.equals(sensorPda(cargo))) {
          // 센서 서명 경로: 센서가 (화물·온도·시각·원본해시)에 서명 → 체인이 Ed25519 검증
          const edIx = Ed25519Program.createInstructionWithPrivateKey({
            privateKey: sensorKp.secretKey,
            message: sensorMessage(cargo, tempX10, ts, dataHash),
          });
          sig = await program.methods
            .recordTemperatureSigned(tempX10, new BN(ts), [...dataHash])
            .accountsPartial({ relayer: operator.publicKey, cargo: new PublicKey(cargo), sensorBinding: sensorPda(cargo), instructions: SYSVAR_INSTRUCTIONS_PUBKEY })
            .preInstructions([edIx])
            .rpc();
        } else {
          sig = await program.methods
            .recordTemperature(tempX10, new BN(ts), [...dataHash])
            .accountsPartial({ oracle: operator.publicKey, cargo: new PublicKey(cargo) })
            .rpc();
        }
        break;
      } catch (e) {
        const now = await withRetry(() => program.account.cargo.fetch(new PublicKey(cargo)), 6).catch(() => null);
        if (now && Buffer.from(now.logHash).equals(logHash)) {
          sig = e.sig || "확인 지연";
          console.warn(`[rec] ${cargo.slice(0, 6)} 확인 단계 오류였지만 체인 반영됨 → 원본 저장`);
          break;
        }
        const changed = now && now.readingCount !== onchain.readingCount;
        if (!changed && i < 3 && !e.txFailed && /429|Too Many|rate limit|blockhash|시간 초과/i.test(String(e?.message || e))) {
          await sleep(1500 * (i + 1));
          continue;
        }
        if (e.txFailed) fs.rmSync(pendingOf(cargo), { force: true }); // 체인이 거절한 거래: 들어갈 일 없음
        throw e;
      }
    }

    row.sig = sig;
    appendLog(cargo, row);
    fs.rmSync(pendingOf(cargo), { force: true });
    clearCache();
    setImmediate(() => autoGrace(cargo));
    return row;
  });
}

// 저장된 원본으로 해시 체인을 다시 계산해 체인 값과 비교
async function verify(cargo) {
  const c = await fetchCargo(cargo);
  const rows = readLog(cargo);
  let h = new PublicKey(cargo).toBuffer();
  let tampered = -1;
  // 방금 저장됐지만 아직 체인 확정 전인 기록(대기 중)은 비교에서 빼고, 체인 건수까지의 해시로 대조
  const n = Math.min(rows.length, c.readingCount);
  rows.slice(0, n).forEach((r, i) => {
    const dh = crypto.createHash("sha256").update(r.raw).digest();
    if (dh.toString("hex") !== r.dataHash && tampered < 0) tampered = i;
    const raw = JSON.parse(r.raw);
    h = chainStep(h, Math.round(raw.tempC * 10), raw.ts, dh);
  });
  const ok = n === c.readingCount && tampered < 0 && h.toString("hex") === c.logHash;
  return {
    ok,
    localCount: rows.length,
    chainCount: c.readingCount,
    pending: rows.length - n,
    localHash: h.toString("hex"),
    chainHash: c.logHash,
    firstBadRow: tampered,
  };
}

// ───────── 시뮬레이터 ─────────
// mode: normal(-20℃ 유지) / door(문 열림, -14℃까지 상승) / failure(냉동기 고장, 영상까지 상승)
const sims = new Map(); // cargo -> { mode, temp }
const TARGET = { normal: -20, door: -14, failure: 3 };
const RATE = { normal: 0.6, door: 1.2, failure: 1.8 };
function simTick() {
  for (const [cargo, s] of sims) {
    s.n = (s.n || 0) + 1;
    if (s.every && s.n % s.every) continue;
    const target = TARGET[s.mode];
    const diff = target - s.temp;
    // 고장 시연이 목표 온도까지 끝난 화물은 1분에 한 번만 기록 (공개 RPC 요청 한도 절약)
    if (s.mode === "failure" && Math.abs(diff) < 0.5 && !s.every) s.every = 6;
    const step = Math.sign(diff) * Math.min(Math.abs(diff), RATE[s.mode]);
    s.temp = s.temp + step + (Math.random() - 0.5) * 0.4;
    recordReading(cargo, Math.round(s.temp * 10) / 10, "sim").catch((e) =>
      console.error(`[sim] ${cargo.slice(0, 6)} 기록 실패:`, e.message)
    );
  }
}
const simTimer = setInterval(simTick, SIM_SECS * 1000);

// 종료 신호(배포·재시작): 새 기록을 멈추고, 보내는 중인 기록이 끝나 원본까지 저장된 뒤 종료
async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  clearInterval(simTimer);
  console.log(`[${sig}] 보내는 중인 기록 마무리 후 종료`);
  await Promise.race([Promise.allSettled([...queues.values()]), sleep(60000)]);
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// 선기록(.pending) 정리: 체인에 들어갔으면 원본에 붙이고, 확실히 안 들어갔으면(2분 지나 블록해시 만료) 버린다.
// 아직 모르면(보낸 직후 재시작 등) 남겨 두고 false → 다음 기록을 미뤄 순서가 꼬이지 않게 한다.
const PENDING_EXPIRE_SECS = 120;
function reconcilePending(cargo, account) {
  const pf = pendingOf(cargo);
  if (!fs.existsSync(pf)) return true;
  let p;
  try {
    p = JSON.parse(fs.readFileSync(pf, "utf8"));
  } catch (e) {
    console.error(`[복구] ${cargo.slice(0, 6)} 선기록 파일 손상 → 버림`, e.message);
    fs.rmSync(pf, { force: true });
    return true;
  }
  const chainHash = Buffer.from(account.logHash).toString("hex");
  const last = readLogTail(cargo, 3).at(-1);
  const lastHash = last ? last.logHash : new PublicKey(cargo).toBuffer().toString("hex");
  if (lastHash === p.logHash) {
    fs.rmSync(pf, { force: true }); // 이미 원본에 있음
    return true;
  }
  if (chainHash === p.logHash && lastHash === p.prevLogHash && account.readingCount === p.prevCount + 1) {
    const { prevCount, prevLogHash, ...row } = p;
    appendLog(cargo, { ...row, sig: row.sig || "재시작 복구" });
    fs.rmSync(pf, { force: true });
    clearCache();
    console.warn(`[복구] ${cargo.slice(0, 6)} 끊겼던 기록 1건을 원본에 되살림`);
    return true;
  }
  if (account.readingCount === p.prevCount) {
    if (Date.now() / 1000 - p.ts > PENDING_EXPIRE_SECS) {
      fs.rmSync(pf, { force: true }); // 만료: 체인에 들어갈 수 없음
      return true;
    }
    return false; // 아직 확정 전일 수 있음 → 기다림
  }
  console.error(`[복구] ${cargo.slice(0, 6)} 선기록과 체인이 어긋남(체인 ${account.readingCount}건, 선기록 이전 ${p.prevCount}건) → repair_log.mjs 확인 필요`);
  fs.renameSync(pf, pf + `.bad-${Date.now()}`);
  return true;
}

// ───────── API ─────────
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  if (req.method === "POST") clearCache();
  next();
});
app.use((req, res, next) => eventLogger(req, res, next));

app.get("/api/info", async (_req, res) => {
  const bal = await cached("bal", () => connection.getBalance(operator.publicKey)).catch(() => null);
  res.json({
    rpc: RPC_URL,
    programId: program.programId.toBase58(),
    operator: operator.publicKey.toBase58(),
    balanceSol: bal == null ? null : bal / 1e9,
    simSecs: SIM_SECS,
    fishPresets: FISH_PRESETS,
    demoTimeScale: DEMO_TIME_SCALE,
  });
});

app.get("/api/cargos", async (_req, res, next) => {
  try {
    // 예전 구조(품질 수명 이전)로 만든 화물 계정은 읽히지 않으므로 건너뜀
    // 화물 주소 목록(registry)을 서버가 기억하고, 한 번의 getMultipleAccounts 로 읽는다
    // (공개 devnet 은 getProgramAccounts 를 매우 엄격히 제한)
    const all = await cached("all", () => loadRegistered());
    const list = all
      .map((x) => ({ ...cargoJson(x.publicKey, x.account), sim: sims.get(x.publicKey.toBase58())?.mode || null }))
      .sort((a, b) => b.createdTs - a.createdTs);
    res.json(list);
  } catch (e) {
    next(e);
  }
});

app.post("/api/cargos", async (req, res, next) => {
  try {
    const b = req.body || {};
    const cargoId = new BN(Date.now());
    const owner = operator.publicKey;
    const [cargo] = PublicKey.findProgramAddressSync(
      [Buffer.from("cargo"), owner.toBuffer(), cargoId.toArrayLike(Buffer, "le", 8)],
      program.programId
    );
    const [mint] = PublicKey.findProgramAddressSync([Buffer.from("mint"), cargo.toBuffer()], program.programId);
    const ownerTokenAccount = getAssociatedTokenAddressSync(mint, owner);
    const sig = await withRetry(() => program.methods
      .registerCargo(
        cargoId,
        String(b.product || "냉동 고등어"),
        String(b.warehouse || "감천항 1창고"),
        new BN(Number(b.weightKg || 1000)),
        Math.round(Number(b.maxTempC ?? -18) * 10),
        Math.round(Number(b.criticalTempC ?? -12) * 10),
        Number(b.toleranceSecs ?? 60),
        // 감정가: 원 입력 → 테스트 USDC(소수 6자리)로 환산
        new BN(toMicro(Number(b.appraisedValue || 10000000) / KRW_PER_USD)),
        operator.publicKey,
        (FISH_PRESETS[b.fishType] || FISH_PRESETS.fatty).temps,
        (FISH_PRESETS[b.fishType] || FISH_PRESETS.fatty).days,
        Number(b.timeScale || DEMO_TIME_SCALE),
        usdcMint
      )
      .accountsPartial({ owner, cargo, mint, ownerTokenAccount })
      .rpc());
    registry.add(cargo.toBase58());
    saveRegistry();
    addEvent(cargo.toBase58(), "register", `입고 등록 · 화물 토큰 ${Number(b.weightKg || 1000).toLocaleString()}개 발행 (1kg = 1개)`, sig);
    if (b.sensor !== false) {
      const ssig = await registerSensor(cargo);
      addEvent(cargo.toBase58(), "sensor", `센서 등록 · 서명 키 ${sensorKp.publicKey.toBase58().slice(0, 6)}… — 이후 센서 서명이 있는 측정만 체인이 인정`, ssig);
    }
    res.json({ address: cargo.toBase58(), mint: mint.toBase58(), sig });
  } catch (e) {
    next(e);
  }
});

// 심사위원 체험용: 정상 상태 + 대출 실행된 시연 화물을 한 번에 만든다 (입고 → 첫 측정 → 한도의 80% 대출)
// 체험 화물이 많아지면 가장 오래된 것부터 상환·출고해 목록을 깔끔하게 유지
const DEMO_NAME = "냉동 고등어 (체험용)";
let demoQueue = Promise.resolve();
let demoWaiting = 0;
app.post("/api/demo-cargo", async (_req, res, next) => {
  // 여러 명이 동시에 눌러도 공개 RPC 가 몰리지 않게 한 건씩 차례로 만든다
  if (demoWaiting >= 5) return res.status(429).json({ error: "체험 화물 요청이 몰렸습니다. 30초 뒤 다시 눌러 주세요." });
  demoWaiting++;
  const job = demoQueue.then(() => makeDemoCargo());
  demoQueue = job.catch(() => {});
  try {
    res.json(await job);
  } catch (e) {
    next(e);
  } finally {
    demoWaiting--;
  }
});
async function makeDemoCargo() {
  {
    const call = async (p, body) => {
      const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `요청 실패 ${r.status}`);
      return j;
    };
    const olds = (await loadRegistered())
      .filter((x) => x.account.status !== 3 && x.account.status !== 5 && x.account.product === DEMO_NAME)
      .sort((a, b) => Number(a.account.createdTs.toString()) - Number(b.account.createdTs.toString()));
    for (const x of olds.slice(0, Math.max(0, olds.length - 2))) {
      const addr = x.publicKey.toBase58();
      sims.delete(addr);
      if (x.account.status === 4) {
        await call(`/api/cargos/${addr}/settle`, {}); // 압류 화물: 처분 정산으로 종결
        continue;
      }
      if (!x.account.lender.equals(PublicKey.default)) await call(`/api/cargos/${addr}/repay`);
      await call(`/api/cargos/${addr}/release`);
    }
    const r = await call("/api/cargos", {
      product: DEMO_NAME,
      warehouse: "감천항 2창고",
      weightKg: 1000,
      appraisedValue: 10000000,
      maxTempC: -18,
      criticalTempC: -12,
      toleranceSecs: 45,
      fishType: "fatty",
      timeScale: 1800,
    });
    await recordReading(r.address, -20.0, "sim");
    sims.set(r.address, { mode: "normal", temp: -20, every: 3 }); // 시연 버튼을 누르기 전엔 30초마다
    clearCache();
    const c = await fetchCargo(r.address);
    await call(`/api/cargos/${r.address}/pledge`, { loanAmountMicro: Math.floor(c.loanLimitMicro * 0.8), lender: "A" });
    clearCache();
    return { address: r.address, loanAmount: (Math.floor(c.loanLimitMicro * 0.8) / 1e6) };
  }
}

app.get("/api/cargos/:addr", async (req, res, next) => {
  try {
    const c = await fetchCargo(req.params.addr);
    res.json({
      ...c,
      sim: sims.get(req.params.addr)?.mode || null,
      readings: readLogTail(req.params.addr),
      events: events[req.params.addr] || [],
    });
  } catch (e) {
    next(e);
  }
});

app.get("/api/cargos/:addr/verify", async (req, res, next) => {
  try {
    res.json(await verify(req.params.addr));
  } catch (e) {
    next(e);
  }
});

// 실제 센서(ESP32 등)가 보내는 곳: { cargo, tempC, sensorId }
app.post("/api/readings", async (req, res, next) => {
  try {
    const { cargo, tempC, sensorId } = req.body || {};
    if (!cargo || typeof tempC !== "number") return res.status(400).json({ error: "cargo, tempC 필요" });
    res.json(await recordReading(cargo, tempC, sensorId || "sensor"));
  } catch (e) {
    next(e);
  }
});

// 시뮬레이터 제어: { mode: normal|door|failure|off }
app.post("/api/cargos/:addr/sim", async (req, res) => {
  const { mode } = req.body || {};
  const addr = req.params.addr;
  try {
    const c = await fetchCargo(addr);
    if (c.timeScale === 1 && mode !== "normal") return res.status(400).json({ error: "실시간 샘플은 시연 조작을 막아 두었습니다. 체험용 화물에서 눌러 주세요." });
  } catch {}
  if (mode === "off") sims.delete(addr);
  else if (TARGET[mode] !== undefined) {
    const cur = sims.get(addr);
    sims.set(addr, { mode, temp: cur ? cur.temp : -20 });
  } else return res.status(400).json({ error: "mode 는 normal|door|failure|off" });
  res.json({ cargo: addr, mode: sims.get(addr)?.mode || null });
});

// 질권 설정 + 대출금 USDC 송금 (데모: 서버가 화주·대출기관 키를 모두 가짐)
// { loanAmount(USDC) | loanAmountMicro, lender: "A"|"B" }
app.post("/api/cargos/:addr/pledge", async (req, res, next) => {
  try {
    const cargo = new PublicKey(req.params.addr);
    const a = await program.account.cargo.fetch(cargo);
    if (a.readingCount === 0 && a.lender.equals(PublicKey.default)) return res.status(400).json({ error: "아직 품온 기록이 없어 담보 평가 전입니다. 첫 기록 뒤 대출할 수 있습니다." });
    const lid = req.body?.lender === "B" ? "B" : "A";
    const lender = ensureLender(lid);
    const micro = req.body?.loanAmountMicro != null ? Number(req.body.loanAmountMicro) : toMicro(req.body?.loanAmount || 0);
    const sig = await withRetry(() => program.methods
      .pledgeCargo(new BN(micro))
      .accountsPartial({
        owner: operator.publicKey,
        lender: lender.publicKey,
        cargo,
        mint: a.mint,
        ownerTokenAccount: getAssociatedTokenAddressSync(a.mint, operator.publicKey),
        loanMint: a.loanMint,
        lenderSettle: getAssociatedTokenAddressSync(a.loanMint, lender.publicKey),
        ownerSettle: getAssociatedTokenAddressSync(a.loanMint, operator.publicKey),
        enforcement: enfPda(cargo),
      })
      .signers([lender])
      .rpc());
    res.json({ sig });
  } catch (e) {
    next(e);
  }
});

// 상환 (화주 서명): { amount(USDC) } 0 또는 생략 = 전액, 일부면 담보 보충
app.post("/api/cargos/:addr/repay", async (req, res, next) => {
  try {
    const cargo = new PublicKey(req.params.addr);
    const a = await program.account.cargo.fetch(cargo);
    const micro = req.body?.amountMicro != null ? Number(req.body.amountMicro) : toMicro(req.body?.amount || 0);
    const sig = await withRetry(() => program.methods
      .repayLoan(new BN(micro))
      .accountsPartial({
        owner: operator.publicKey,
        cargo,
        mint: a.mint,
        ownerTokenAccount: getAssociatedTokenAddressSync(a.mint, operator.publicKey),
        loanMint: a.loanMint,
        ownerSettle: getAssociatedTokenAddressSync(a.loanMint, operator.publicKey),
        lenderSettle: getAssociatedTokenAddressSync(a.loanMint, a.lender),
      })
      .rpc());
    res.json({ sig });
  } catch (e) {
    next(e);
  }
});

// 화물별 금융 거래 내역 (서버 메모리 + 파일). 각 항목은 체인 트랜잭션 서명을 가진다
const EVENTS_PATH = path.join(DATA_DIR, "events.json");
const events = fs.existsSync(EVENTS_PATH) ? JSON.parse(fs.readFileSync(EVENTS_PATH, "utf8")) : {};
function addEvent(cargo, kind, text, sig) {
  (events[cargo] ||= []).push({ kind, text, sig, ts: Math.floor(Date.now() / 1000) });
  fs.writeFileSync(EVENTS_PATH, JSON.stringify(events));
}
function eventLogger(req, res, next) {
  // 성공한 쓰기 요청을 거래 내역에 남김
  const m = req.path.match(/^\/api\/cargos\/([^/]+)\/(pledge|repay|release|grace|seize|settle)$/);
  if (req.method !== "POST" || !m) return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (body?.sig) {
      const b = req.body || {};
      const text =
        m[2] === "pledge"
          ? `${LENDERS[b.lender === "B" ? "B" : "A"].name} → 화주 대출금 송금 · 질권 설정`
          : m[2] === "repay"
            ? b.amount || b.amountMicro
              ? `화주 → 대출기관 일부 상환 (담보 보충)`
              : `화주 → 대출기관 전액 상환 · 동결 해제`
            : m[2] === "grace"
              ? `담보 보충 유예 시작 (${GRACE_SECS / 3600}시간)`
              : m[2] === "seize"
                ? body.immediate
                  ? `품온 이탈(담보 불인정) → 즉시 질권 실행 · 화물 토큰 ${body.tokens}개 → 대출기관`
                  : `유예기간 만료 → 질권 실행 · 화물 토큰 ${body.tokens}개 → 대출기관`
                : m[2] === "settle"
                  ? `처분 정산 · 회수 ${body.proceeds} USDC · 잔존 채무 ${body.residual} USDC`
                  : `출고 · 화물 토큰 소각`;
      addEvent(m[1], m[2], text, body.sig);
    }
    return json(body);
  };
  next();
}

// ───────── 부실·처분 (질권 실행) ─────────
function lenderIdOf(pk) {
  for (const id of Object.keys(LENDERS)) if (ensureLender(id).publicKey.equals(pk)) return id;
  return null;
}
// 유예 시계 시작 (누구나 — 체인이 margin_call 이 참일 때만 허용)
app.post("/api/cargos/:addr/grace", async (req, res, next) => {
  try {
    res.json({ sig: await startGrace(req.params.addr) });
  } catch (e) {
    next(e);
  }
});
// 질권 실행 (대출기관 서명): 유예 만료 또는 품온 이탈
app.post("/api/cargos/:addr/seize", async (req, res, next) => {
  try {
    const cargo = new PublicKey(req.params.addr);
    const a = await program.account.cargo.fetch(cargo);
    const lid = lenderIdOf(a.lender);
    if (!lid) return res.status(400).json({ error: "이 데모가 키를 가진 대출기관의 질권이 아닙니다" });
    const lender = ensureLender(lid);
    const sig = await withRetry(() => program.methods
      .seizeCollateral()
      .accountsPartial({
        payer: operator.publicKey,
        lender: lender.publicKey,
        cargo,
        mint: a.mint,
        ownerTokenAccount: getAssociatedTokenAddressSync(a.mint, a.owner),
        lenderTokenAccount: getAssociatedTokenAddressSync(a.mint, lender.publicKey),
        enforcement: enfPda(cargo),
      })
      .signers([lender])
      .rpc());
    sims.delete(req.params.addr);
    clearCache();
    const e = await program.account.enforcement.fetch(enfPda(cargo));
    res.json({ sig, tokens: num(e.tokensSeized), immediate: e.immediate, debt: fromMicro(e.debtAtSeizure) });
  } catch (e) {
    next(e);
  }
});
// 처분 정산 (대출기관 서명): { proceeds(USDC) } 생략하면 압류 시 담보가치로 매각했다고 본다 (데모)
app.post("/api/cargos/:addr/settle", async (req, res, next) => {
  try {
    const cargo = new PublicKey(req.params.addr);
    const a = await program.account.cargo.fetch(cargo);
    const e0 = await program.account.enforcement.fetch(enfPda(cargo));
    const lender = ensureLender(lenderIdOf(a.lender) || "A");
    // 데모 기본 회수액: 압류 시 담보가치의 85% (품온 이탈 화물은 할인 매각 50%)
    const micro = req.body?.proceeds != null ? toMicro(req.body.proceeds) : Math.floor(num(e0.collateralAtSeizure) * (e0.immediate ? 0.5 : 0.85));
    const sig = await withRetry(() => program.methods
      .settleDisposal(new BN(micro))
      .accountsPartial({
        lender: lender.publicKey,
        cargo,
        mint: a.mint,
        lenderTokenAccount: getAssociatedTokenAddressSync(a.mint, lender.publicKey),
        enforcement: enfPda(cargo),
      })
      .signers([lender])
      .rpc());
    clearCache();
    const e = await program.account.enforcement.fetch(enfPda(cargo));
    res.json({ sig, proceeds: fromMicro(e.proceeds), residual: fromMicro(e.residualDebt), surplus: fromMicro(e.surplus) });
  } catch (e) {
    next(e);
  }
});

// 지갑 잔고 (테스트 USDC)
app.get("/api/wallets", async (_req, res, next) => {
  try {
    const list = [{ id: "owner", name: "화주(수산 유통사)", pk: operator.publicKey }];
    for (const id of Object.keys(LENDERS)) list.push({ id, name: LENDERS[id].name, pk: ensureLender(id).publicKey });
    const out = await cached("wallets", () =>
      Promise.all(list.map(async (w) => ({ id: w.id, name: w.name, address: w.pk.toBase58(), usdc: await usdcBalance(w.pk) })))
    );
    res.json({ usdcMint: usdcMint.toBase58(), krwPerUsd: KRW_PER_USD, wallets: out });
  } catch (e) {
    next(e);
  }
});

app.post("/api/cargos/:addr/release", async (req, res, next) => {
  try {
    const cargo = new PublicKey(req.params.addr);
    const a = await program.account.cargo.fetch(cargo);
    sims.delete(req.params.addr);
    const sig = await withRetry(() => program.methods
      .releaseCargo()
      .accountsPartial({
        owner: operator.publicKey,
        cargo,
        mint: a.mint,
        ownerTokenAccount: getAssociatedTokenAddressSync(a.mint, operator.publicKey),
      })
      .rpc());
    res.json({ sig });
  } catch (e) {
    next(e);
  }
});

// 웹 대시보드
const WEB_DIST = path.join(__dirname, "..", "web", "dist");
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST));
  app.get(/^\/(?!api).*/, (_req, res) => res.sendFile(path.join(WEB_DIST, "index.html")));
}

app.use((err, _req, res, _next) => {
  let msg = err?.error?.errorMessage || err?.message || String(err);
  // 프로그램 오류는 로그의 "Error Message: …" 를 꺼내 사람이 읽을 문장으로
  const logs = [].concat(err?.logs || err?.transactionLogs || [], [String(err?.message || "")]).join("\n");
  const m = logs.match(/Error Message: ([^\n"']+?)\.?(?:["'\n]|$)/);
  if (m) msg = m[1];
  console.error("[api]", msg);
  res.status(500).json({ error: msg });
});

await ensureUsdc();
// 화물 주소 목록이 비어 있으면 한 번만 체인 전체를 훑어 채운다
if (registry.size === 0) {
  try {
    const raw = await withRetry(() =>
      connection.getProgramAccounts(program.programId, {
        filters: [{ memcmp: program.coder.accounts.memcmp("cargo") }, { dataSize: CARGO_SIZE }],
        dataSlice: { offset: 0, length: 0 },
      })
    , 6);
    for (const r of raw) registry.add(r.pubkey.toBase58());
    saveRegistry();
    console.log(`화물 주소 ${registry.size}개 불러옴`);
  } catch (e) {
    console.error("화물 주소 불러오기 실패", e.message);
  }
}
// 시작 때: 끊긴 선기록 정리 + 원본·체인 건수 대조 (출고 전 화물만)
try {
  for (const x of await loadRegistered()) {
    if (x.account.status >= 3) continue;
    const addr = x.publicKey.toBase58();
    reconcilePending(addr, x.account);
    const nLocal = readLog(addr).length;
    if (x.account.readingCount > 0 && nLocal !== x.account.readingCount)
      console.warn(`[대조] ${addr.slice(0, 6)} 원본 ${nLocal}건 ≠ 체인 ${x.account.readingCount}건${fs.existsSync(pendingOf(addr)) ? " (확정 대기 1건)" : " → repair_log.mjs 필요"}`);
  }
} catch (e) {
  console.error("시작 대조 실패", e.message);
}
// 재시작해도 실제 시간 샘플 화물(배속 1, 출고 전)은 정상 보관 시뮬레이터를 다시 켠다
if (process.env.AUTO_SAMPLE_SIM !== "0") {
  try {
    for (const x of await loadRegistered()) {
      // 실제 시간 샘플 + 기록이 이미 쌓인 담보 화물(시연용 이탈 샘플 등)은 계속 측정 → "측정 중단" 오표시 방지
      const a = x.account;
      if (a.status < 3 && (a.timeScale === 1 || (a.readingCount > 0 && !a.lender.equals(PublicKey.default))))
        sims.set(x.publicKey.toBase58(), { mode: "normal", temp: -20, every: a.timeScale === 1 ? 1 : 4 });
    }
    console.log(`샘플 시뮬레이터 ${sims.size}개 재시작`);
  } catch (e) {
    console.error("샘플 시뮬레이터 복구 실패", e.message);
  }
}
app.listen(PORT, () => {
  console.log(`cold-rwa 서버 http://localhost:${PORT} | 테스트 USDC ${usdcMint.toBase58()}`);
  console.log(`  RPC ${RPC_URL} | 프로그램 ${program.programId.toBase58()} | 운영자 ${operator.publicKey.toBase58()}`);
});
