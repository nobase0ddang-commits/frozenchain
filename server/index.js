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
import { fileURLToPath } from "node:url";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";

const { AnchorProvider, Program, Wallet, BN } = anchor;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RPC_URL = process.env.RPC_URL || "http://127.0.0.1:8899";
const KEYPAIR = process.env.KEYPAIR || path.join(os.homedir(), ".config/solana/id.json");
const PORT = Number(process.env.PORT || 8787);
const SIM_SECS = Number(process.env.SIM_SECS || 5);
const DATA_DIR = path.join(__dirname, "data");
const IDL_PATH = path.join(__dirname, "..", "target", "idl", "cold_rwa.json");

fs.mkdirSync(DATA_DIR, { recursive: true });

const operator = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEYPAIR, "utf8"))));
const connection = new Connection(RPC_URL, "confirmed");
const provider = new AnchorProvider(connection, new Wallet(operator), { commitment: "confirmed" });
const idl = JSON.parse(fs.readFileSync(IDL_PATH, "utf8"));
const program = new Program(idl, provider);

const STATUS = ["정상", "주의", "이탈", "출고"];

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
function appendLog(cargo, row) {
  fs.appendFileSync(fileOf(cargo), JSON.stringify(row) + "\n");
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
const CARGO_SIZE = Number(process.env.CARGO_SIZE || 339);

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
    mint: a.mint.toBase58(),
    cargoId: a.cargoId.toString(),
    product: a.product,
    warehouse: a.warehouse,
    weightKg: Number(a.weightKg.toString()),
    maxTempC: a.maxTempX10 / 10,
    criticalTempC: a.criticalTempX10 / 10,
    toleranceSecs: a.toleranceSecs,
    appraisedValue: value,
    status: a.status,
    statusName: STATUS[a.status] ?? "?",
    qualityBps: a.qualityBps,
    collateralValue: collateral,
    ltvBps: a.ltvBps,
    loanLimit: Math.floor((collateral * a.ltvBps) / 10000),
    pledged,
    lender: pledged ? a.lender.toBase58() : null,
    lenderName: pledged ? lenderName(a.lender) : null,
    loanAmount: Number(a.loanAmount.toString()),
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
const CACHE_MS = Number(process.env.CACHE_MS || 2500);
const cache = new Map();
async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < CACHE_MS) return hit.p;
  const p = fn();
  cache.set(key, { t: Date.now(), p });
  p.catch(() => cache.delete(key));
  return p;
}
const clearCache = () => cache.clear();

async function fetchCargo(address) {
  return cached(`one:${address}`, async () => {
    const pk = new PublicKey(address);
    const a = await program.account.cargo.fetch(pk);
    return cargoJson(pk, a);
  });
}

// ───────── 온도 기록 (화물마다 순서대로) ─────────
const queues = new Map();
function enqueue(cargo, job) {
  const prev = queues.get(cargo) || Promise.resolve();
  const next = prev.catch(() => {}).then(job);
  queues.set(cargo, next);
  return next;
}

async function recordReading(cargo, tempC, sensorId = "sim") {
  return enqueue(cargo, async () => {
    const onchain = await program.account.cargo.fetch(new PublicKey(cargo));
    let ts = Math.floor(Date.now() / 1000);
    const lastTs = Number(onchain.lastTs.toString());
    if (ts <= lastTs) ts = lastTs + 1;
    const tempX10 = Math.round(tempC * 10);
    const raw = { cargo, sensorId, tempC: tempX10 / 10, ts };
    const rawStr = JSON.stringify(raw);
    const dataHash = crypto.createHash("sha256").update(rawStr).digest();

    const sig = await program.methods
      .recordTemperature(tempX10, new BN(ts), [...dataHash])
      .accountsPartial({ oracle: operator.publicKey, cargo: new PublicKey(cargo) })
      .rpc();

    const logHash = chainStep(Buffer.from(onchain.logHash), tempX10, ts, dataHash);
    const row = { raw: rawStr, tempX10, ts, dataHash: dataHash.toString("hex"), logHash: logHash.toString("hex"), sig };
    appendLog(cargo, row);
    clearCache();
    return row;
  });
}

// 저장된 원본으로 해시 체인을 다시 계산해 체인 값과 비교
async function verify(cargo) {
  const c = await fetchCargo(cargo);
  const rows = readLog(cargo);
  let h = new PublicKey(cargo).toBuffer();
  let tampered = -1;
  rows.forEach((r, i) => {
    const dh = crypto.createHash("sha256").update(r.raw).digest();
    if (dh.toString("hex") !== r.dataHash && tampered < 0) tampered = i;
    const raw = JSON.parse(r.raw);
    h = chainStep(h, Math.round(raw.tempC * 10), raw.ts, dh);
  });
  const ok = rows.length === c.readingCount && h.toString("hex") === c.logHash;
  return {
    ok,
    localCount: rows.length,
    chainCount: c.readingCount,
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
    const target = TARGET[s.mode];
    const diff = target - s.temp;
    const step = Math.sign(diff) * Math.min(Math.abs(diff), RATE[s.mode]);
    s.temp = s.temp + step + (Math.random() - 0.5) * 0.4;
    recordReading(cargo, Math.round(s.temp * 10) / 10, "sim").catch((e) =>
      console.error(`[sim] ${cargo.slice(0, 6)} 기록 실패:`, e.message)
    );
  }
}
setInterval(simTick, SIM_SECS * 1000);

// ───────── API ─────────
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  if (req.method === "POST") clearCache();
  next();
});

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
    const all = await cached("all", async () => {
      const raw = await connection.getProgramAccounts(program.programId, {
        // 현재 구조의 계정 크기(8 + INIT_SPACE = 339)만. 예전 구조(315)는 잘못 읽히므로 제외
        filters: [{ memcmp: program.coder.accounts.memcmp("cargo") }, { dataSize: CARGO_SIZE }],
      });
      const out = [];
      for (const r of raw) {
        try {
          out.push({ publicKey: r.pubkey, account: program.coder.accounts.decode("cargo", r.account.data) });
        } catch {
          /* 예전 구조 */
        }
      }
      return out;
    });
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
    const sig = await program.methods
      .registerCargo(
        cargoId,
        String(b.product || "냉동 고등어"),
        String(b.warehouse || "감천항 1창고"),
        new BN(Number(b.weightKg || 1000)),
        Math.round(Number(b.maxTempC ?? -18) * 10),
        Math.round(Number(b.criticalTempC ?? -12) * 10),
        Number(b.toleranceSecs ?? 60),
        new BN(Number(b.appraisedValue || 10000000)),
        operator.publicKey,
        (FISH_PRESETS[b.fishType] || FISH_PRESETS.fatty).temps,
        (FISH_PRESETS[b.fishType] || FISH_PRESETS.fatty).days,
        Number(b.timeScale || DEMO_TIME_SCALE)
      )
      .accountsPartial({ owner, cargo, mint, ownerTokenAccount })
      .rpc();
    res.json({ address: cargo.toBase58(), mint: mint.toBase58(), sig });
  } catch (e) {
    next(e);
  }
});

app.get("/api/cargos/:addr", async (req, res, next) => {
  try {
    const c = await fetchCargo(req.params.addr);
    res.json({ ...c, sim: sims.get(req.params.addr)?.mode || null, readings: readLog(req.params.addr) });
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
  if (mode === "off") sims.delete(addr);
  else if (TARGET[mode] !== undefined) {
    const cur = sims.get(addr);
    sims.set(addr, { mode, temp: cur ? cur.temp : -20 });
  } else return res.status(400).json({ error: "mode 는 normal|door|failure|off" });
  res.json({ cargo: addr, mode: sims.get(addr)?.mode || null });
});

// 질권 설정 (데모: 서버가 소유자·대출기관 키를 모두 가짐) { loanAmount, lender: "A"|"B" }
app.post("/api/cargos/:addr/pledge", async (req, res, next) => {
  try {
    const cargo = new PublicKey(req.params.addr);
    const a = await program.account.cargo.fetch(cargo);
    const lid = req.body?.lender === "B" ? "B" : "A";
    const lender = ensureLender(lid);
    const sig = await program.methods
      .pledgeCargo(new BN(Number(req.body?.loanAmount || 0)))
      .accountsPartial({
        owner: operator.publicKey,
        lender: lender.publicKey,
        cargo,
        mint: a.mint,
        ownerTokenAccount: getAssociatedTokenAddressSync(a.mint, operator.publicKey),
      })
      .signers([lender])
      .rpc();
    res.json({ sig });
  } catch (e) {
    next(e);
  }
});

app.post("/api/cargos/:addr/repay", async (req, res, next) => {
  try {
    const cargo = new PublicKey(req.params.addr);
    const a = await program.account.cargo.fetch(cargo);
    const lender = Object.keys(LENDERS).map(ensureLender).find((k) => k.publicKey.equals(a.lender));
    if (!lender) return res.status(400).json({ error: "이 서버가 모르는 대출기관입니다" });
    const sig = await program.methods
      .repayLoan()
      .accountsPartial({
        lender: lender.publicKey,
        cargo,
        mint: a.mint,
        ownerTokenAccount: getAssociatedTokenAddressSync(a.mint, a.owner),
      })
      .signers([lender])
      .rpc();
    res.json({ sig });
  } catch (e) {
    next(e);
  }
});

app.post("/api/cargos/:addr/release", async (req, res, next) => {
  try {
    const cargo = new PublicKey(req.params.addr);
    const a = await program.account.cargo.fetch(cargo);
    sims.delete(req.params.addr);
    const sig = await program.methods
      .releaseCargo()
      .accountsPartial({
        owner: operator.publicKey,
        cargo,
        mint: a.mint,
        ownerTokenAccount: getAssociatedTokenAddressSync(a.mint, operator.publicKey),
      })
      .rpc();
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
  const msg = err?.error?.errorMessage || err?.message || String(err);
  console.error("[api]", msg);
  res.status(500).json({ error: msg });
});

app.listen(PORT, () => {
  console.log(`cold-rwa 서버 http://localhost:${PORT}`);
  console.log(`  RPC ${RPC_URL} | 프로그램 ${program.programId.toBase58()} | 운영자 ${operator.publicKey.toBase58()}`);
});
