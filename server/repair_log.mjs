// 온도 원본 기록(data/<화물>.jsonl) 복구 도구
// 체인에는 들어갔는데 서버가 "실패"로 잘못 판단해 원본 저장을 놓친 기록을, 체인 거래 내역에서 되살린다.
// 거래 안의 (온도, 시각, 원본 해시)로 원본 JSON 을 다시 만들고, sha256 이 원본 해시와 같을 때만 넣는다.
//
//   node repair_log.mjs scan  <화물주소> [최대쪽수]   → data/<화물>.found.json 저장 (읽기만)
//   node repair_log.mjs apply <화물주소>             → 원본에 합치고 체인 해시와 대조, 같을 때만 저장 (서버를 멈춘 뒤 실행)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import anchor from "@coral-xyz/anchor";
import { Connection, PublicKey } from "@solana/web3.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RPC_URL = process.env.RPC_URL || "https://api.devnet.solana.com";
const IDL_PATH = path.join(__dirname, "..", "target", "idl", "cold_rwa.json");
const [mode, cargo, maxPagesArg] = process.argv.slice(2);
if (!["scan", "apply"].includes(mode) || !cargo) {
  console.error("사용법: node repair_log.mjs scan|apply <화물주소> [최대쪽수]");
  process.exit(1);
}
const pk = new PublicKey(cargo);
const file = path.join(__dirname, "data", `${cargo}.jsonl`);
const foundFile = path.join(__dirname, "data", `${cargo}.found.json`);
const conn = new Connection(RPC_URL, "confirmed");
const idl = JSON.parse(fs.readFileSync(IDL_PATH, "utf8"));
const coder = new anchor.BorshCoder(idl);
const programId = new PublicKey(idl.address);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function retry(fn, tries = 8) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries - 1) throw e;
      await sleep(2000 * (i + 1));
    }
  }
}
const pick = (o, ...keys) => keys.map((k) => o[k]).find((v) => v !== undefined);

function readRows() {
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
async function chainState() {
  const info = await retry(() => conn.getAccountInfo(pk));
  let a;
  for (const n of ["Cargo", "cargo"]) {
    try {
      a = coder.accounts.decode(n, info.data);
      break;
    } catch {}
  }
  return { count: Number(pick(a, "reading_count", "readingCount")), logHash: Buffer.from(pick(a, "log_hash", "logHash")) };
}
function chainStep(prev, tempX10, ts, dataHash) {
  const t = Buffer.alloc(2);
  t.writeInt16LE(tempX10);
  const s = Buffer.alloc(8);
  s.writeBigInt64LE(BigInt(ts));
  return crypto.createHash("sha256").update(Buffer.concat([prev, t, s, dataHash])).digest();
}
function hashOf(rows) {
  let h = pk.toBuffer();
  for (const r of rows) {
    const raw = JSON.parse(r.raw);
    h = chainStep(h, Math.round(raw.tempC * 10), raw.ts, crypto.createHash("sha256").update(r.raw).digest());
  }
  return h;
}

if (mode === "scan") {
  const rows = readRows();
  const known = new Set(rows.map((r) => r.sig));
  const sensors = [...new Set(rows.map((r) => JSON.parse(r.raw).sensorId))];
  const st = await chainState();
  const deficit = st.count - rows.length;
  console.log(`원본 ${rows.length}건 · 체인 ${st.count}건 · 빠진 기록 ${deficit}건`);
  if (deficit <= 0) process.exit(0);
  const maxPages = Number(maxPagesArg || 60);
  const found = [];
  let before;
  for (let page = 0; page < maxPages && found.length < deficit; page++) {
    const list = await retry(() => conn.getSignaturesForAddress(pk, { before, limit: 1000 }));
    if (!list.length) break;
    before = list[list.length - 1].signature;
    const cand = list.filter((x) => !x.err && !known.has(x.signature));
    for (const c of cand) {
      const tx = await retry(() => conn.getTransaction(c.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }));
      await sleep(400);
      if (!tx) continue;
      const msg = tx.transaction.message;
      const keys = msg.staticAccountKeys;
      for (const ix of msg.compiledInstructions) {
        if (!keys[ix.programIdIndex].equals(programId)) continue;
        const d = coder.instruction.decode(Buffer.from(ix.data));
        if (!d || !/record_?temperature/i.test(d.name)) continue;
        const tempX10 = Number(pick(d.data, "temp_x10", "tempX10"));
        const ts = Number(pick(d.data, "ts").toString());
        const dataHash = Buffer.from(pick(d.data, "data_hash", "dataHash"));
        let raw = null;
        for (const sensorId of sensors) {
          const s = JSON.stringify({ cargo, sensorId, tempC: tempX10 / 10, ts });
          if (crypto.createHash("sha256").update(s).digest().equals(dataHash)) raw = s;
        }
        found.push({ sig: c.signature, tempX10, ts, dataHash: dataHash.toString("hex"), raw });
        console.log(`  찾음 ${new Date(ts * 1000).toISOString()} ${tempX10 / 10}℃ 원본복원=${raw ? "예" : "아니오"}`);
      }
    }
    console.log(`쪽 ${page + 1}: 후보 ${cand.length} · 누적 ${found.length}/${deficit}`);
    await sleep(1500);
  }
  fs.writeFileSync(foundFile, JSON.stringify(found, null, 1));
  console.log(`저장: ${foundFile} (${found.length}건)`);
} else {
  const found = JSON.parse(fs.readFileSync(foundFile, "utf8"));
  if (found.some((f) => !f.raw)) {
    console.error("원본을 되살리지 못한 기록이 있어 중단");
    process.exit(2);
  }
  const rows = readRows();
  const known = new Set(rows.map((r) => r.sig));
  const merged = rows.concat(
    found.filter((f) => !known.has(f.sig)).map((f) => ({ raw: f.raw, tempX10: f.tempX10, ts: f.ts, dataHash: f.dataHash, sig: f.sig, recovered: true }))
  );
  merged.sort((a, b) => a.ts - b.ts);
  // 그래프용 남은 수명은 바로 앞 기록 값을 이어 씀
  for (let i = 0; i < merged.length; i++) if (merged[i].lifeLeftPct == null) merged[i].lifeLeftPct = merged[i - 1]?.lifeLeftPct ?? 100;
  const st = await chainState();
  const h = hashOf(merged);
  console.log(`합친 원본 ${merged.length}건 · 체인 ${st.count}건 · 해시 ${h.equals(st.logHash) ? "일치" : "불일치"}`);
  if (merged.length !== st.count || !h.equals(st.logHash)) {
    console.error("체인과 맞지 않아 저장하지 않음");
    process.exit(3);
  }
  fs.copyFileSync(file, file + ".bak");
  fs.writeFileSync(file, merged.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log("복구 완료 (원래 파일은 .bak)");
}
