// 부실·처분(질권 실행) 시나리오 점검 — 서버(8787)가 떠 있는 상태에서 실행
//   node scripts/smoke_seize.mjs
// A. 주의(LTV 50%) → 보충 요청 → 유예 시계 자동 시작 → 유예 중 압류 거부 → 만료 후 압류 → 상환·이중담보 거부 → 처분 정산
// B. 품온 이탈(담보인정 0%) → 유예 없이 즉시 압류
// C. 일부 상환으로 보충 → 옛 유예 시계로 압류 거부
// D. 정상 화물 압류 시도 거부
const B = process.env.API || "http://127.0.0.1:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(method, path, body) {
  const r = await fetch(B + path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { ok: r.ok, j: await r.json().catch(() => ({})) };
}
let pass = 0;
const must = (cond, msg) => {
  if (!cond) {
    console.error("✗", msg);
    process.exit(1);
  }
  pass++;
  console.log("✓", msg);
};
const get = async (a) => (await call("GET", `/api/cargos/${a}`)).j;
const SCALE = 21600; // 1초 = 6시간 → 48시간 유예 = 8초

async function newLoan(label, frac = 1) {
  const reg = await call("POST", "/api/cargos", {
    product: label, warehouse: "감천항 1창고", weightKg: 1000, appraisedValue: 10000000,
    maxTempC: -18, criticalTempC: -12, toleranceSecs: 3600, fishType: "fatty", timeScale: SCALE,
  });
  must(reg.ok, `[${label}] 화물 등록`);
  const A = reg.j.address;
  must((await call("POST", "/api/readings", { cargo: A, tempC: -20, sensorId: "smoke" })).ok, `[${label}] 첫 측정 -20℃`);
  await sleep(1100);
  const c = await get(A);
  const p = await call("POST", `/api/cargos/${A}/pledge`, { loanAmountMicro: Math.floor(c.loanLimitMicro * frac), lender: "A" });
  must(p.ok, `[${label}] 질권 + 대출 실행 ${p.j.error || ""}`);
  await sleep(1500);
  return A;
}
async function waitFor(A, pred, label, secs = 30) {
  for (let i = 0; i < secs; i++) {
    const c = await get(A);
    if (pred(c)) return c;
    await sleep(1000);
  }
  must(false, `${label} (시간 초과)`);
}

// ── D. 정상 화물 압류 거부
{
  const A = await newLoan("D-정상", 0.8);
  const s = await call("POST", `/api/cargos/${A}/seize`);
  must(!s.ok && /실행할 수 없|NotSeizable|보충 요청/.test(s.j.error || ""), `[D] 정상 화물 압류 거부: ${s.j.error}`);
  const g = await call("POST", `/api/cargos/${A}/grace`);
  must(!g.ok, `[D] 보충 요청 없는 화물은 유예 시계 시작 거부: ${g.j.error}`);
}

// ── A. 유예 → 압류 → 처분 정산
{
  const A = await newLoan("A-유예", 1);
  must((await call("POST", "/api/readings", { cargo: A, tempC: -15, sensorId: "smoke" })).ok, "[A] 문 열림 -15℃ 기록");
  let c = await waitFor(A, (c) => c.status === 1 && c.marginCall && c.enforcement?.graceActive, "[A] 주의 → 보충 요청 → 유예 시계 자동 시작");
  must(true, `[A] 유예 시작 · 한도 $${c.loanLimit} < 잔액 $${c.loanAmount} · 남은 ${c.enforcement.graceSecsLeft}초(실제 48시간)`);
  const early = await call("POST", `/api/cargos/${A}/seize`);
  must(!early.ok, `[A] 유예 중 압류 거부: ${early.j.error}`);
  await sleep((c.enforcement.graceSecsLeft + 2) * 1000);
  c = await get(A);
  must(c.enforcement?.seizable, "[A] 유예 만료 → 압류 가능 표시");
  const s = await call("POST", `/api/cargos/${A}/seize`);
  must(s.ok && s.j.tokens === 1000 && !s.j.immediate, `[A] 질권 실행: 화물 토큰 ${s.j.tokens}개 → A저축은행 ${s.j.error || ""}`);
  await sleep(1500);
  c = await get(A);
  must(c.status === 4 && !c.marginCall && c.enforcement.debtAtSeizure > 0, `[A] 상태 압류 · 잔존 채무 $${c.enforcement.debtAtSeizure} 기록 (채무는 소멸하지 않음)`);
  const rp = await call("POST", `/api/cargos/${A}/repay`, { amount: 1 });
  must(!rp.ok, `[A] 압류 뒤 상환 거래 거부: ${rp.j.error}`);
  const dbl = await call("POST", `/api/cargos/${A}/pledge`, { loanAmountMicro: 1000000, lender: "B" });
  must(!dbl.ok, `[A] 압류 화물 재담보 거부: ${dbl.j.error}`);
  const st = await call("POST", `/api/cargos/${A}/settle`, { proceeds: 3000 });
  must(st.ok && Math.abs(st.j.residual - (c.enforcement.debtAtSeizure - 3000)) < 0.02, `[A] 처분 정산: 회수 $${st.j.proceeds} → 잔존 채무 $${st.j.residual} ${st.j.error || ""}`);
  await sleep(1500);
  c = await get(A);
  must(c.status === 5 && c.enforcement.settledTs, "[A] 상태 처분 정산(종결)");
}

// ── B. 품온 이탈 → 즉시 압류
{
  const A = await newLoan("B-이탈", 0.8);
  must((await call("POST", "/api/readings", { cargo: A, tempC: -5, sensorId: "smoke" })).ok, "[B] 냉동기 고장 -5℃ 기록");
  let c = await waitFor(A, (c) => c.status === 2 && c.marginCall, "[B] 이탈 → 담보인정 0% → 보충 요청");
  must(c.enforcement?.seizable && c.enforcement.immediate, "[B] 유예 없이 즉시 압류 가능 표시");
  const s = await call("POST", `/api/cargos/${A}/seize`);
  must(s.ok && s.j.immediate, `[B] 즉시 질권 실행 (부패 위험) ${s.j.error || ""}`);
}

// ── C. 일부 상환으로 보충 → 옛 시계 무효
{
  const A = await newLoan("C-보충", 1);
  must((await call("POST", "/api/readings", { cargo: A, tempC: -15, sensorId: "smoke" })).ok, "[C] 문 열림 -15℃ 기록");
  let c = await waitFor(A, (c) => c.marginCall && c.enforcement?.graceActive, "[C] 유예 시계 시작");
  const r = await call("POST", `/api/cargos/${A}/repay`, { amountMicro: c.loanAmountMicro - c.loanLimitMicro });
  must(r.ok, `[C] 부족분 일부 상환 (담보 보충) ${r.j.error || ""}`);
  await sleep(SCALE ? 9000 : 0);
  c = await get(A);
  must(!c.marginCall && !c.enforcement?.graceActive, "[C] 보충 완료 → 유예 시계 무효");
  const s = await call("POST", `/api/cargos/${A}/seize`);
  must(!s.ok, `[C] 보충 뒤 압류 거부: ${s.j.error}`);
}

console.log(`\n부실·처분 시나리오 ${pass}단계 통과`);
