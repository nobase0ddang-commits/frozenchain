// devnet 실서버에서 질권 실행 경로 확인: 체험 화물 → 냉동기 고장 → 이탈 → 즉시 질권 실행 → 처분 정산
//   node scripts/devnet_seize_demo.mjs [API]
const H = process.argv[2] || "http://64.176.230.17:8787";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (p, b) => {
  const r = await fetch(H + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b || {}) });
  return { ok: r.ok, j: await r.json().catch(() => ({})) };
};
const get = async (p) => (await fetch(H + p)).json();
const d = await post("/api/demo-cargo");
if (!d.ok) throw new Error(d.j.error);
const A = d.j.address;
console.log("화물", A);
await post(`/api/cargos/${A}/sim`, { mode: "failure" });
let c;
for (let i = 0; i < 60; i++) {
  await sleep(5000);
  c = await get(`/api/cargos/${A}`);
  console.log(`  상태 ${c.statusName} · 보충요청 ${c.marginCall} · 실행가능 ${c.enforcement?.seizable}`);
  if (c.enforcement?.seizable) break;
}
const s = await post(`/api/cargos/${A}/seize`);
console.log("질권 실행", s.j);
await sleep(4000);
const st = await post(`/api/cargos/${A}/settle`);
console.log("처분 정산", st.j);
c = await get(`/api/cargos/${A}`);
console.log("최종", c.statusName, c.enforcement);
console.log("거래", (c.events || []).map((e) => `${e.kind} ${e.sig}`).join("\n"));
