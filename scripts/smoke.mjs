// 전체 시나리오 점검: 서버(8787)가 떠 있는 상태에서 실행
//   node scripts/smoke.mjs
const B = process.env.API || "http://127.0.0.1:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, body) {
  const r = await fetch(B + path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  return { ok: r.ok, j };
}
const must = (cond, msg) => {
  if (!cond) {
    console.error("✗", msg);
    process.exit(1);
  }
  console.log("✓", msg);
};

const reg = await call("POST", "/api/cargos", {
  product: "냉동 고등어",
  warehouse: "감천항 1창고",
  weightKg: 1000,
  appraisedValue: 10000000,
  maxTempC: -18,
  criticalTempC: -12,
  toleranceSecs: 20,
  fishType: "fatty",
  timeScale: 21600, // 1초 = 6시간
});
must(reg.ok, `화물 등록 ${reg.j.address || reg.j.error}`);
const A = reg.j.address;
const get = async () => (await call("GET", `/api/cargos/${A}`)).j;

for (const t of [-20.1, -19.8, -20.3]) {
  const r = await call("POST", "/api/readings", { cargo: A, tempC: t, sensorId: "smoke" });
  must(r.ok, `정상 온도 ${t}℃ 기록`);
  await sleep(1100);
}
let c = await get();
const usedNormal = c.lifeUsedPct;
const tsNormal = c.lastTs;
must(c.status === 0 && c.ltvBps === 7000 && c.loanLimit > 6500000,
  `정상 · 남은 수명 ${c.remainingDays18}일(${c.lifeUsedPct}% 소진) · 대출한도 ${c.loanLimit}`);
must(c.pslDays18 > 65 && c.pslDays18 < 75, `지방어 -18℃ 품질 수명 ${c.pslDays18}일 (Torry 보간)`);

const loan = c.loanLimit;
const p = await call("POST", `/api/cargos/${A}/pledge`, { loanAmount: loan });
must(p.ok, `질권 설정 ${loan.toLocaleString()}원 ${p.j.error || ""}`);
const p2 = await call("POST", `/api/cargos/${A}/pledge`, { loanAmount: 1000000, lender: "B" });
must(!p2.ok, `다른 금융사(B캐피탈) 이중담보 거부됨: ${p2.j.error}`);
c = await get();
must(c.lenderName === "A저축은행", `질권자는 그대로 A저축은행`);

for (const t of [-16.5, -15.2, -14.8]) {
  const r = await call("POST", "/api/readings", { cargo: A, tempC: t, sensorId: "smoke" });
  must(r.ok, `이탈 온도 ${t}℃ 기록`);
  await sleep(1100);
}
c = await get();
must(c.status === 1, `상태 주의 · 남은 수명 ${c.qualityBps / 100}% · 대출한도 ${c.loanLimit}`);
must(c.speedVs18 > 1.3, `-14.8℃에서 수명 소진 속도 ${c.speedVs18}배 (-18℃ 대비)`);
// 따뜻한 구간의 초당 소진량이 정상 구간보다 커야 한다
const tsStart = c.createdTs;
const rateNormal = usedNormal / Math.max(1, tsNormal - tsStart);
const rateWarm = (c.lifeUsedPct - usedNormal) / Math.max(1, c.lastTs - tsNormal);
must(rateWarm > rateNormal, `따뜻할 때 수명이 더 빨리 줄어듦 (초당 ${rateWarm.toFixed(3)}% > ${rateNormal.toFixed(3)}%)`);
must(c.marginCall, `담보 보충 요청 켜짐 (잔액 ${c.loanAmount} > 한도 ${c.loanLimit})`);

const r = await call("POST", "/api/readings", { cargo: A, tempC: -11.5, sensorId: "smoke" });
must(r.ok, "한계 초과 -11.5℃ 기록");
c = await get();
must(c.status === 2 && c.loanLimit === 0, `상태 이탈 · 품질 ${c.qualityBps / 100}% · 대출한도 0`);

const rel = await call("POST", `/api/cargos/${A}/release`);
must(!rel.ok, `질권 중 출고 거부됨: ${rel.j.error}`);
const rp = await call("POST", `/api/cargos/${A}/repay`);
must(rp.ok, "상환 확인 · 동결 해제");
const rel2 = await call("POST", `/api/cargos/${A}/release`);
must(rel2.ok, "출고 · 토큰 소각");

const v = (await call("GET", `/api/cargos/${A}/verify`)).j;
must(v.ok, `원본 ${v.localCount}건 ↔ 체인 해시 일치`);
console.log("\n전체 시나리오 통과");
