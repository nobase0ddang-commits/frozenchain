// 센서 서명 위조 시험 (로컬 검증기 + 임시 서버 8790 이 떠 있을 때)
//   cd server && RPC_URL=http://127.0.0.1:8899 API=http://127.0.0.1:8790 node test_sensor.mjs
// 1) 센서 등록 화물에 서버 오라클 키로 기록 → 거부
// 2) 다른 키(공격자)의 서명 → 거부
// 3) 센서 서명은 맞지만 중계자가 온도를 바꿔 제출 → 거부
// 4) 다른 화물에 쓰인 서명 재사용 → 거부
// 5) 정상 센서 서명 → 통과
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, Ed25519Program, SYSVAR_INSTRUCTIONS_PUBKEY } from "@solana/web3.js";
const { AnchorProvider, Program, Wallet, BN } = anchor;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RPC = process.env.RPC_URL || "http://127.0.0.1:8899";
const API = process.env.API || "http://127.0.0.1:8790";
const idl = JSON.parse(fs.readFileSync(process.env.IDL || path.join(__dirname, "..", "target", "idl", "cold_rwa.json"), "utf8"));
const operator = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(os.homedir(), ".config/solana/id.json"), "utf8"))));
const sensor = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.SENSOR || path.join(__dirname, "sensor.json"), "utf8"))));
const program = new Program(idl, new AnchorProvider(new Connection(RPC, "confirmed"), new Wallet(operator), { commitment: "confirmed" }));
const pda = (seed, c) => PublicKey.findProgramAddressSync([Buffer.from(seed), c.toBuffer()], program.programId)[0];
const msgOf = (cargo, t, ts, h) => {
  const a = Buffer.alloc(2); a.writeInt16LE(t);
  const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(ts));
  return Buffer.concat([Buffer.from("FROZENCHAIN/reading/v1"), cargo.toBuffer(), a, b, h]);
};
let pass = 0;
const must = (c, m) => { if (!c) { console.error("✗", m); process.exit(1); } pass++; console.log("✓", m); };
const expectFail = async (fn, re, m) => {
  try { await fn(); must(false, `${m} (통과해 버림)`); } catch (e) {
    const s = String(e?.message || e) + JSON.stringify(e?.logs || "");
    must(re.test(s), `${m} → 거부: ${(s.match(/Error Message: ([^.\n"]+)/) || [, s.slice(0, 80)])[1]}`);
  }
};
const reg = await (await fetch(`${API}/api/cargos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ product: "센서 위조 시험", timeScale: 1 }) })).json();
const cargo = new PublicKey(reg.address);
let c = await program.account.cargo.fetch(cargo);
must(c.oracle.equals(pda("sensor", cargo)), "등록 즉시 센서 바인딩 · 오라클 키 경로 봉인");
const h = crypto.randomBytes(32);
let ts = Math.floor(Date.now() / 1000);
const signed = (kp, msg, t, tsv, hh) => program.methods
  .recordTemperatureSigned(t, new BN(tsv), [...hh])
  .accountsPartial({ relayer: operator.publicKey, cargo, sensorBinding: pda("sensor", cargo), instructions: SYSVAR_INSTRUCTIONS_PUBKEY })
  .preInstructions([Ed25519Program.createInstructionWithPrivateKey({ privateKey: kp.secretKey, message: msg })])
  .rpc();
await expectFail(() => program.methods.recordTemperature(-180, new BN(ts), [...h]).accountsPartial({ oracle: operator.publicKey, cargo }).rpc(), /NotOracle|오라클|ConstraintHasOne|2001/, "1) 서버 오라클 키로 직접 기록");
await expectFail(() => signed(Keypair.generate(), msgOf(cargo, -180, ts, h), -180, ts, h), /BadSensorSignature|센서 서명/, "2) 공격자 키 서명");
await expectFail(() => signed(sensor, msgOf(cargo, -250, ts, h), -180, ts, h), /BadSensorSignature|센서 서명/, "3) 센서는 -25.0℃에 서명, 중계자가 -18.0℃로 바꿔 제출");
await expectFail(() => signed(sensor, msgOf(Keypair.generate().publicKey, -180, ts, h), -180, ts, h), /BadSensorSignature|센서 서명/, "4) 다른 화물용 서명 재사용");
const sig = await signed(sensor, msgOf(cargo, -180, ts, h), -180, ts, h);
c = await program.account.cargo.fetch(cargo);
must(c.readingCount === 1 && c.lastTempX10 === -180, `5) 정상 센서 서명 기록 통과 (${sig.slice(0, 10)}…)`);
await expectFail(() => signed(sensor, msgOf(cargo, -180, ts, h), -180, ts, h), /StaleReading|오래된/, "6) 같은 서명 재전송");
// 7) 질권 설정 뒤 센서 교체 시도 → 거부 (화주가 자기 키로 바꿔 정상 온도 주입 방지)
const pl = await fetch(`${API}/api/cargos/${cargo.toBase58()}/pledge`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ loanAmount: 100, lender: "A" }) });
must(pl.ok, "질권 설정");
await expectFail(() => program.methods.registerSensor(Keypair.generate().publicKey).accountsPartial({ owner: operator.publicKey, cargo, sensorBinding: pda("sensor", cargo) }).rpc(), /SensorLocked|센서를 등록·교체/, "7) 질권 중 화주가 센서 키 교체");
console.log(`\n센서 서명 위조 시험 ${pass}단계 통과`);
