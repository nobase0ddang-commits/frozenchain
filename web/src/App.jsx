import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ReferenceLine,
  ReferenceArea,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";
import QRCode from "qrcode";

// ───────── 공통 ─────────
const STATUS_CLASS = ["ok", "warn", "bad", "done", "bad", "done"];
// 금액은 테스트 USDC. 원화는 고정 환율 환산(참고용)
const usd = (n) =>
  n == null ? "-" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// 화면 주 표기는 원화(고정 환율 환산), USDC 는 보조
const fmtHours = (h) => (h >= 1 ? `${Math.round(h * 10) / 10}시간` : `${Math.round(h * 60)}분`);
const won = (n, rate = 1400) => {
  if (n == null) return "-";
  const v = n * rate;
  if (Math.abs(v) < 1) return "0원";
  if (Math.abs(v) < 10000) return `${Math.round(v).toLocaleString("ko-KR")}원`;
  return `${Math.round(v / 10000).toLocaleString("ko-KR")}만원`;
};
const usdc = (n) => (n == null ? "" : `${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDC`);
const krw = (n, rate) => (n == null || !rate ? "" : `≈ ${Math.round((n * rate) / 10000).toLocaleString("ko-KR")}만원`);
const short = (s) => (s ? s.slice(0, 4) + "…" + s.slice(-4) : "");
const clock = (ts) => {
  const t = new Date(ts * 1000);
  return [t.getHours(), t.getMinutes(), t.getSeconds()].map((v) => String(v).padStart(2, "0")).join(":");
};
const hhmmss = (ts) => new Date(ts * 1000).toLocaleTimeString("ko-KR", { hour12: false });
const ymdhm = (ts) => new Date(ts * 1000).toLocaleString("ko-KR", { hour12: false });
const STALE_SECS = 90; // 이 시간 넘게 측정이 없으면 "측정 중단"

async function api(path, opts) {
  const r = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

function explorer(info, kind, id) {
  if (!info) return "#";
  const rpc = info.rpc;
  let q = "";
  if (rpc.includes("devnet")) q = "?cluster=devnet";
  else if (rpc.includes("testnet")) q = "?cluster=testnet";
  else if (!rpc.includes("mainnet")) q = `?cluster=custom&customUrl=${encodeURIComponent(rpc)}`;
  return `https://explorer.solana.com/${kind}/${id}${q}`;
}

// 품질 수명(일): 체인과 같은 보간 (ln 수명 직선, 가장 따뜻한 점 위로 연장)
function pslDays(points, tempC) {
  const x = points.map((p) => p.tempC);
  const y = points.map((p) => Math.log(Math.max(1, p.days)));
  if (tempC <= x[0]) return Math.exp(y[0]);
  let i = 0;
  while (i + 2 < x.length && tempC > x[i + 1]) i++;
  return Math.exp(y[i] + ((y[i + 1] - y[i]) * (tempC - x[i])) / (x[i + 1] - x[i]));
}

// 아직 품온 기록이 하나도 없는 화물: 평가 전 (대출 불가)
const noData = (c) => c && c.readingCount === 0 && c.status < 3;
const stName = (c) => (noData(c) ? "측정 대기" : c.statusName);
const isStale = (c) => c && c.readingCount > 0 && c.status < 3 && Date.now() / 1000 - c.lastTs > STALE_SECS;

// 주소 해시: #lender, #cert-<화물주소>
function useHash() {
  const [h, setH] = useState(location.hash);
  useEffect(() => {
    const f = () => setH(location.hash);
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  return h;
}

export default function App() {
  const hash = useHash();
  if (hash.startsWith("#cert-")) return <Certificate addr={hash.slice(6)} />;
  return <Dashboard initialTab={hash === "#lender" ? "lender" : "cargo"} />;
}

function Dashboard({ initialTab }) {
  const [info, setInfo] = useState(null);
  const [cargos, setCargos] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [verify, setVerify] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [tab, setTab] = useState(initialTab);
  const [wallets, setWallets] = useState(null);
  // 화면에서 일어난 변화 기록 (방금 일어난 일) + 시연 시작 시점 대출한도(변화량 표시용)
  const [feed, setFeed] = useState([]);
  const [toast, setToast] = useState(null);
  const prevRef = useRef({});
  const baseRef = useRef({});
  const selRef = useRef(null);
  useEffect(() => {
    selRef.current = selected;
  }, [selected]);

  const loadList = useCallback(async () => {
    try {
      // 출고 화물은 숨김. 실제 시간 샘플을 맨 위에, 그다음 최신 순
      const list = (await api("/api/cargos"))
        .filter((c) => c.status !== 3 && (c.status !== 5 || c.address === selRef.current))
        .sort((a, b) => (a.timeScale === 1 ? 0 : 1) - (b.timeScale === 1 ? 0 : 1) || b.createdTs - a.createdTs);
      setCargos(list);
      setSelected((s) => s || (list.find((c) => c.timeScale > 1 && c.status === 0 && c.pledged && !noData(c)) || list[0])?.address || null);
    } catch (e) {
      console.warn("목록 갱신 실패", e.message);
    }
  }, []);

  const loadDetail = useCallback(async () => {
    if (!selected) return;
    try {
      const nd = await api(`/api/cargos/${selected}`);
      // 고른 화물이 출고되면 목록의 다른 화물로 옮김 (출고 화물은 목록에서 숨김)
      if (nd.status === 3 && !location.hash.startsWith("#cert-")) {
        setSelected(null);
        setDetail(null);
        loadList();
        return;
      }
      trackChanges(nd);
      setDetail(nd);
    } catch (e) {
      console.warn("상세 갱신 실패", e.message);
    }
  }, [selected]);

  useEffect(() => {
    api("/api/info").then(setInfo).catch((e) => setErr(e.message));
    loadList();
    const t = setInterval(loadList, 5000);
    return () => clearInterval(t);
  }, [loadList]);

  useEffect(() => {
    setVerify(null);
    loadDetail();
    const t = setInterval(loadDetail, 3000);
    return () => clearInterval(t);
  }, [loadDetail]);

  useEffect(() => {
    const load = () => api("/api/wallets").then(setWallets).catch(() => {});
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, []);

  // 직전 상태와 비교해 의미 있는 변화만 사건으로 남긴다
  function trackChanges(n) {
    const p = prevRef.current[n.address];
    prevRef.current[n.address] = n;
    if (!baseRef.current[n.address]) baseRef.current[n.address] = { limit: n.loanLimit, collateral: n.collateralValue, label: "처음 열었을 때" };
    if (!p || noData(n)) return;
    const r = n.krwPerUsd;
    const out = [];
    if (p.sim !== n.sim && n.sim) {
      baseRef.current[n.address] = { limit: n.loanLimit, collateral: n.collateralValue, label: `'${SIM_NAME[n.sim]}' 시작` };
      out.push({ tone: "info", text: `시연: ${SIM_NAME[n.sim]} 시작`, short: SIM_NAME[n.sim] });
    }
    if (p.status !== 4 && n.status === 4)
      out.push({ tone: "bad", text: `질권 실행 · 화물 토큰 ${n.weightKg.toLocaleString()}개 → ${n.lenderName} (실물 처분 대기)`, short: "질권 실행" });
    if (p.enforcement && !p.enforcement.graceActive && n.enforcement?.graceActive)
      out.push({ tone: "warn", text: `담보 보충 유예 시작 · 실제 ${n.enforcement.graceHoursReal}시간 안에 보충하지 않으면 질권 실행`, short: "유예 시작" });
    if (p.status !== n.status && n.status < 3)
      out.push({
        tone: STATUS_CLASS[n.status],
        text: `상태 ${p.statusName} → ${n.statusName} · 담보인정비율 ${p.ltvBps / 100}% → ${n.ltvBps / 100}%`,
        short: `${n.statusName} 판정`,
      });
    if (!p.marginCall && n.marginCall) out.push({ tone: "bad", text: `추가담보 요구 발생 · 부족 ${won(n.loanAmount - n.loanLimit, r)}`, short: "추가담보 요구" });
    if (p.marginCall && !n.marginCall && n.pledged) out.push({ tone: "ok", text: "담보 보충 완료 · 한도 이내로 회복", short: "보충 완료" });
    if (!p.pledged && n.pledged) out.push({ tone: "ok", text: `대출 실행 ${won(n.loanAmount, r)} · 화물 토큰 동결` });
    if (p.pledged && !n.pledged) out.push({ tone: "ok", text: "전액 상환 · 동결 해제" });
    const last = prevRef.current[`lim:${n.address}`] ?? p.loanLimit;
    if (Math.abs(n.loanLimit - last) * r >= 500000) {
      prevRef.current[`lim:${n.address}`] = n.loanLimit;
      out.push({
        tone: n.loanLimit < last ? "warn" : "ok",
        text: `대출한도 ${won(last, r)} → ${won(n.loanLimit, r)} (${n.loanLimit < last ? "▼" : "▲"}${won(Math.abs(n.loanLimit - last), r)})`,
        short: `한도 ${n.loanLimit < last ? "▼" : "▲"}${won(Math.abs(n.loanLimit - last), r)}`,
        noMark: true,
      });
    } else if (prevRef.current[`lim:${n.address}`] == null) prevRef.current[`lim:${n.address}`] = p.loanLimit;
    if (!out.length) return;
    const now = Date.now();
    const items = out.map((e, i) => ({ ...e, id: `${now}-${i}`, at: now, addr: n.address, ts: n.lastTs, product: n.product, tag: cargoTag(n) }));
    setFeed((f) => [...items.reverse(), ...f].slice(0, 30));
    setToast(items[0]);
  }
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const act = async (label, fn) => {
    setBusy(label);
    try {
      setErr("");
      await fn();
      await loadList();
      await loadDetail();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy("");
    }
  };

  return (
    <>
    <header className="topbar">
      <div className="topbar-in">
        <div className="brand">
          <span className="logo">❄</span>
          <div>
            <h1>프로즌체인</h1>
            <p>냉동 수산물 품질 연동 담보관리 · 부산 감천항</p>
          </div>
        </div>
        <nav className="tabs">
          <button className={tab === "cargo" ? "on" : ""} onClick={() => setTab("cargo")}>
            화물 보기 <small>화주·창고</small>
          </button>
          <button className={tab === "lender" ? "on" : ""} onClick={() => setTab("lender")}>
            대출기관 보기 <small>A저축은행</small>
          </button>
        </nav>
        <div className="net">
          {info && (
            <>
              <span className="live"><i className="pulse" /> 센서 수신 중 · Solana {info.rpc.includes("devnet") ? "Devnet" : "Localnet"}</span>
              <a href={explorer(info, "address", info.programId)} target="_blank" rel="noreferrer" className="mono">
                프로그램 {short(info.programId)}
              </a>
            </>
          )}
        </div>
      </div>
    </header>
    <div className="app">

      {err && (
        <div className="error" onClick={() => setErr("")}>
          {err} <span className="muted">(닫기)</span>
        </div>
      )}

      {tab === "lender" && (
        <Portfolio
          cargos={cargos}
          onOpen={(addr) => {
            setSelected(addr);
            setTab("cargo");
          }}
        />
      )}

      {tab === "cargo" && (
        <div className="guide">
          <b className="guide-t">60초 체험</b>
          <ol>
            <li><b>1</b> 체험 화물 만들기</li>
            <li><b>2</b> 「문 열림」·「냉동기 고장」</li>
            <li><b>3</b> 한도 하락 · 추가담보 요구</li>
            <li><b>4</b> 「B캐피탈 중복 담보」 차단</li>
          </ol>
          <button
            className="primary"
            disabled={!!busy}
            onClick={() =>
              act("demo", async () => {
                const r = await api("/api/demo-cargo", { method: "POST" });
                await loadList();
                setSelected(r.address);
                const now = Date.now();
                setFeed((f) => [{ id: `demo-${now}`, at: now, addr: r.address, ts: now / 1000, tone: "ok", noMark: true, short: "대출 실행", text: `체험 화물 입고 · A저축은행 ${won(r.loanAmount)} 대출 실행 (한도의 80%) · 이제 「문 열림」을 눌러 보세요` }, ...f].slice(0, 30));
              })
            }
          >
            {busy === "demo" ? "만드는 중… (5~20초)" : "▶ 새 체험 화물 만들기"}
          </button>
        </div>
      )}

      <main style={tab === "lender" ? { display: "none" } : undefined}>
        <aside>
          <div className="aside-head">
            <h2>보관 화물 {cargos.length}</h2>
            <button onClick={() => setShowForm(true)}>
              + 입고 등록
            </button>
          </div>
          {cargos.length === 0 && <p className="muted empty">등록된 화물 없음</p>}
          {cargos.map((c) => (
            <button key={c.address} className={`card s-${STATUS_CLASS[c.status]} ${selected === c.address ? "sel" : ""}`} onClick={() => setSelected(c.address)}>
              <div className="card-top">
                <strong>{c.product} <span className="code">{cargoCode(c)}</span></strong>
                <span className={`badge ${noData(c) ? "done" : STATUS_CLASS[c.status]}`}>{stName(c)}</span>
              </div>
              <div className="card-mid muted">
                <span className={`kind ${c.timeScale === 1 ? "live" : ""}`}>{cargoTag(c)}</span> {c.warehouse} · {c.weightKg.toLocaleString()}kg
              </div>
              <div className="card-bot">
                <span className="temp">{c.lastTempC == null ? "—" : `${c.lastTempC.toFixed(1)}℃`}</span>
                <span className="muted">대출한도 <b className={`card-lim ${STATUS_CLASS[c.status]}`}>{noData(c) ? "평가 전" : won(c.loanLimit, c.krwPerUsd)}</b></span>
              </div>
              {c.pledged && (
                <div className={`sim-tag ${c.marginCall ? "bad-text" : ""}`}>
                  담보 설정{c.marginCall ? " · 보충 필요" : ""}
                </div>
              )}
              {c.status > 0 && c.status < 3 && c.lastTempC != null && c.lastTempC <= c.maxTempC && <div className="sim-tag muted">과거 이탈 이력 · 한도 복구 안 됨</div>}
              {isStale(c) && <div className="sim-tag warn-text">⏸ 측정 중단</div>}
            </button>
          ))}
          <Feed items={feed} />
        </aside>

        <section className="detail">
          {!detail ? (
            <p className="muted empty">화물을 선택하세요.</p>
          ) : (
            <DetailView
              d={detail}
              base={baseRef.current[detail.address]}
              marks={feed.filter((e) => e.addr === detail.address && !e.noMark).slice(0, 4)}
              info={info}
              wallets={wallets}
              busy={busy}
              verify={verify}
              act={act}
              onVerify={() => act("verify", async () => setVerify(await api(`/api/cargos/${selected}/verify`)))}
            />
          )}
        </section>
      </main>

      {toast && (
        <div className={`toast t-${toast.tone}`} role="status" aria-live="polite">
          <b>방금</b> {toast.text}
          <small>{toast.product} {toast.tag}</small>
        </div>
      )}

      {showForm && (
        <RegisterForm
          busy={busy}
          onClose={() => setShowForm(false)}
          onSubmit={(body) =>
            act("register", async () => {
              const r = await api("/api/cargos", { method: "POST", body });
              setSelected(r.address);
              setShowForm(false);
            })
          }
        />
      )}
    </div>
    </>
  );
}

const SIM_NAME = { normal: "정상 보관", door: "문 열림", failure: "냉동기 고장" };
const SIM_HINT = { normal: "-20℃ 유지", door: "-14℃까지 상승", failure: "영상까지 상승" };
// 화물 구분용 짧은 번호와 종류 (이름이 같아도 구분되게)
const cargoCode = (c) => `FC-${String(c.cargoId ?? "").slice(-4).padStart(4, "0")}`;
const cargoTag = (c) => (c.timeScale === 1 ? "실시간 샘플" : "시연용 · 배속");

// 방금 일어난 일 (화면에서 감지한 변화)
function Feed({ items }) {
  return (
    <div className="feed">
      <h3>방금 일어난 일</h3>
      {items.length === 0 ? (
        <p className="muted small">시연 버튼을 누르면 상태·대출한도 변화가 여기에 쌓입니다.</p>
      ) : (
        <ul>
          {items.slice(0, 8).map((e) => (
            <li key={e.id} className={`f-${e.tone}`}>
              <span className="mono muted">{clock(e.at / 1000)}</span>
              <span>{e.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// 상태 판정 사유 (현재 온도와 과거 이력을 구분해 보여줌)
function EnforcementPanel({ d, busy, act, post }) {
  const e = d.enforcement;
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (!e?.graceActive) return;
    const t = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(t);
  }, [e?.graceActive]);
  if (!e || (!d.marginCall && d.status < 3) || d.status === 3) return null;
  const r = d.krwPerUsd;
  const left = e.graceActive ? Math.max(0, Math.ceil(e.graceDeadline - now)) : null;
  const total = e.graceActive ? Math.max(1, e.graceDeadline - e.graceSince) : 1;
  const realLeft = left != null ? (left * Math.max(1, d.timeScale)) / 3600 : null;
  const tx = (sig) => sig;
  return (
    <div className={`enforce e-${d.status >= 4 ? "done" : e.seizable ? "bad" : "warn"}`}>
      <div className="enf-head">
        <b>질권 실행 절차</b>
        <span className="enf-steps">
          <i className={d.marginCall || d.status >= 4 ? "on" : ""}>① 보충 요청</i>
          <i className={e.graceActive || e.immediate || d.status >= 4 ? "on" : ""}>② 유예 {e.graceHoursReal}시간</i>
          <i className={d.status >= 4 ? "on" : ""}>③ 질권 실행</i>
          <i className={d.status === 5 ? "on" : ""}>④ 처분 정산</i>
        </span>
      </div>
      {d.status < 3 && e.immediate && (
        <div className="enf-body">
          <div>품온 이탈 → 담보인정 0% · <b>부패 위험으로 유예 없이 질권 실행 가능</b></div>
          <button className="danger" disabled={!!busy} onClick={() => act("seize", () => post("seize"))}>질권 실행 · 화물 토큰 {d.weightKg.toLocaleString()}개 회수</button>
        </div>
      )}
      {d.status < 3 && !e.immediate && e.graceActive && (
        <div className="enf-body">
          <div className="enf-clock">
            <div className="enf-bar"><i style={{ width: `${Math.min(100, (1 - left / total) * 100)}%` }} /></div>
            {left > 0 ? (
              <span>보충 기한까지 <b>{left}초</b> <small>(실제 시간 약 {realLeft.toFixed(1)}시간 · 배속)</small> · 기한 안에 {won(d.loanAmount - d.loanLimit, r)} 보충하면 해소</span>
            ) : (
              <span><b>유예기간 만료</b> · 보충되지 않아 대출기관이 질권을 실행할 수 있습니다</span>
            )}
          </div>
          {e.seizable || left === 0 ? (
            <button className="danger" disabled={!!busy} onClick={() => act("seize", () => post("seize"))}>질권 실행 · 화물 토큰 {d.weightKg.toLocaleString()}개 → {d.lenderName}</button>
          ) : (
            <button disabled title="체인이 유예기간 전 실행을 거부합니다">질권 실행 (유예 중 · 체인이 거부)</button>
          )}
        </div>
      )}
      {d.status < 3 && !e.immediate && !e.graceActive && d.marginCall && (
        <div className="enf-body"><span className="muted">유예 시계 시작 중… (체인이 보충 요청 상태를 확인한 뒤 시작)</span></div>
      )}
      {d.status === 4 && (
        <div className="enf-body">
          <div>
            {e.wasImmediate ? "품온 이탈로 즉시" : "유예기간 만료 후"} 질권 실행 · 화물 토큰 <b>{(e.tokensSeized || 0).toLocaleString()}개</b>가 {d.lenderName}로 이전됨 (화주 위임·동결 → 해제 → 이전, 한 거래)
          </div>
          <div className="enf-nums">
            <span>압류 시 채무 <b>{won(e.debtAtSeizure, r)}</b></span>
            <span>압류 시 담보가치 <b>{won(e.collateralAtSeizure, r)}</b></span>
            <span className="muted">채무는 처분 정산 전까지 남습니다</span>
          </div>
          <button disabled={!!busy} onClick={() => act("settle", () => post("settle", {}))}>처분 정산 · 공판장 {e.wasImmediate ? "할인 매각(50%)" : "매각(85%)"} {won(e.collateralAtSeizure * (e.wasImmediate ? 0.5 : 0.85), r)} 가정</button>
        </div>
      )}
      {d.status === 5 && (
        <div className="enf-body enf-nums">
          <span>회수액 <b>{won(e.proceeds, r)}</b></span>
          <span>잔존 채무 <b className={e.residualDebt > 0 ? "bad-text" : ""}>{won(e.residualDebt, r)}</b></span>
          {e.surplus > 0 && <span>초과 회수(화주 반환) <b>{won(e.surplus, r)}</b></span>}
          <span className="muted">압류 토큰 소각 · 화물 종결</span>
        </div>
      )}
    </div>
  );
}

function statusReason(d) {
  if (d.status === 2) {
    if (d.peakTempC != null && d.peakTempC >= d.criticalTempC) return `사유: 한계 ${d.criticalTempC}℃ 도달 (최고 ${d.peakTempC.toFixed(1)}℃)`;
    return `사유: 기준 초과 누적 ${d.excursionSecs}초 > 허용 ${d.toleranceSecs}초`;
  }
  if (d.status === 1) return `사유: 기준 ${d.maxTempC}℃ 초과 이력 (최고 ${d.peakTempC?.toFixed(1)}℃)`;
  return "";
}

// ───────── 화물 상세 ─────────
function DetailView({ d, base, marks, info, wallets, busy, verify, act, onVerify }) {
  const a = d.address;
  const post = (path, body) => api(`/api/cargos/${a}/${path}`, { method: "POST", body });
  const chart = useMemo(
    () => (d.readings || []).slice(-120).map((r) => ({ t: clock(r.ts), temp: r.tempX10 / 10, life: r.lifeLeftPct ?? null })),
    [d]
  );
  const stale = isStale(d);
  const byHistory = d.status > 0 && d.status < 3 && d.lastTempC != null && d.peakTempC != null && d.lastTempC <= d.maxTempC;
  // 비교 기준: 이번 화면에서 본 첫 값, 없으면 '정상 판정(담보인정 70%)이었을 때'의 한도
  const ref = base || (d.status > 0 && d.status < 3 && !noData(d) ? { limit: (d.collateralValue * 7000) / 10000, label: "정상 판정 시" } : null);
  const [proof, setProof] = useState(null);
  useEffect(() => {
    setProof(null);
    if (d.readingCount > 0) api(`/api/cargos/${a}/verify`).then(setProof).catch(() => {});
  }, [a]);
  // 차트 위 사건 표시: 사건이 난 시각에 가장 가까운 측정점
  const markAt = (ts) => {
    const r = (d.readings || []).slice(-120).find((x) => x.ts >= ts);
    return r ? clock(r.ts) : null;
  };

  return (
    <>
      <div className={`hero h-${noData(d) ? "done" : STATUS_CLASS[d.status]}`}>
        <div className="hero-id">
          <div className="hero-k">
            {d.warehouse} · {d.weightKg.toLocaleString()}kg
          </div>
          <h2>{d.product} <span className="code light">{cargoCode(d)}</span></h2>
          <div className="hero-status">
            <span className="hero-icon">{noData(d) ? "…" : ["✓", "!", "✕", "■", "⚖", "■"][d.status]}</span>
            {stName(d)}
            <span className="hero-ltv">담보인정비율 {d.ltvBps / 100}%</span>
          </div>
          {statusReason(d) && <div className="hero-reason">{statusReason(d)}</div>}
          {d.status > 0 && d.status < 3 && !noData(d) && (
            <div className="hero-chain">
              온도 이탈 <i>→</i> 담보인정 {d.ltvBps / 100}% <i>→</i> <b>대출한도 {won(d.loanLimit, d.krwPerUsd)}</b>
            </div>
          )}
          {proof && (
            <div className={`proof ${proof.ok ? "" : "bad"}`} title="서버의 온도 원본과 블록체인 해시를 대조한 결과">
              {proof.ok ? "✓ 온도 기록 무결성 확인" : "✕ 기록 대조 불일치"} · Solana {Math.max(proof.chainCount, d.readingCount).toLocaleString()}건{d.sensorSigned ? " · 센서 서명 온체인 검증(Ed25519)" : ""}
            </div>
          )}
          {stale && <div className="hero-stale">⏸ 측정 중단 · 평가 보류</div>}
          {!stale && d.sim && d.sim !== "normal" && d.lastTs && Date.now() / 1000 - d.lastTs > 30 && (
            <div className="hero-stale">⏳ 블록체인 기록 지연 · 공개 devnet 혼잡으로 재시도 중 (확정된 기록만 반영)</div>
          )}
        </div>
        <div className="hero-temp">
          {byHistory ? (
            <>
              <div className="hero-k">판정 근거 · 입고 후 최고 품온</div>
              <div className="hero-big hot">{d.peakTempC.toFixed(1)}℃</div>
              <div className="hero-k">기준 {d.maxTempC}℃ · 한계 {d.criticalTempC}℃</div>
              <div className="hero-note">현재 {d.lastTempC.toFixed(1)}℃ · 회복했지만 손상 이력은 남음</div>
            </>
          ) : (
            <>
              <div className="hero-k">현재 품온</div>
              <Flash value={d.lastTempC} className="hero-big">{d.lastTempC == null ? "—" : `${d.lastTempC.toFixed(1)}℃`}</Flash>
              <div className="hero-k">기준 {d.maxTempC}℃ · 한계 {d.criticalTempC}℃</div>
            </>
          )}
        </div>
        <div className="hero-money">
          <div className="hero-k">대출한도</div>
          <Flash value={d.loanLimit} className="hero-big xl">{noData(d) ? "평가 전" : won(d.loanLimit, d.krwPerUsd)}</Flash>
          {ref && !noData(d) && Math.abs(d.loanLimit - ref.limit) * d.krwPerUsd >= 10000 && (
            <div className={`delta ${d.loanLimit < ref.limit ? "down" : "up"}`}>
              {d.loanLimit < ref.limit ? "▼" : "▲"} {won(Math.abs(d.loanLimit - ref.limit), d.krwPerUsd)} <small>{ref.label} {won(ref.limit, d.krwPerUsd)} 대비</small>
            </div>
          )}
          <div className="hero-k">{d.pledged ? `대출 잔액 ${won(d.loanAmount, d.krwPerUsd)} · ${d.lenderName}` : noData(d) ? "첫 품온 기록 뒤 평가" : "대출 없음"}</div>
          {!noData(d) && <div className="hero-fx">{usdc(d.loanLimit)} · 1 USDC = {d.krwPerUsd.toLocaleString()}원 환산</div>}
          {d.pledged && d.status < 3 && (
            <div className="usage" title="대출 잔액 ÷ 대출한도">
              <div className="usage-bar"><i style={{ width: `${Math.min(100, d.loanLimit > 0 ? (d.loanAmount / d.loanLimit) * 100 : 100)}%` }} className={d.marginCall ? "over" : ""} /></div>
              <span>{d.loanLimit > 0 ? `한도 사용 ${Math.round((d.loanAmount / d.loanLimit) * 100)}%` : `한도 초과 ${won(d.loanAmount - d.loanLimit, d.krwPerUsd)}`}</span>
            </div>
          )}
          {d.status === 4 && <div className="hero-k">질권 실행됨 · 실물 처분 대기</div>}
          {d.status === 5 && <div className="hero-k">처분 정산 완료 · 화물 종결</div>}
          {d.marginCall && (
            <div className="hero-alert">
              <div className="ha-t">추가담보 요구액</div>
              <div className="ha-v">{won(d.loanAmount - d.loanLimit, d.krwPerUsd)}</div>
              <div className="ha-note">{d.status === 2 ? "품온 이탈 · 유예 없이 질권 실행 가능" : "48시간 유예 후 미보충 시 질권 실행"}</div>
              <button className="danger" title="담보를 더 넣는 대신 초과한 만큼 대출을 갚아 해소" disabled={!!busy} onClick={() => act("topup", () => post("repay", { amountMicro: d.loanAmountMicro - d.loanLimitMicro }))}>
                초과분 상환으로 해소
              </button>
            </div>
          )}
        </div>
      </div>

      {d.status < 3 && d.timeScale === 1 && (
        <div className="scenario locked">
          <span className="scenario-label">실시간</span>
          <span>실제 시간 측정 샘플 · 시연은 체험용 화물에서</span>
          <span className="spacer" />
          <a className="btn-link" href={`#cert-${a}`}>담보확인서</a>
        </div>
      )}
      <EnforcementPanel d={d} busy={busy} act={act} post={post} />

      {d.status < 3 && d.timeScale !== 1 && (
        <div className="scenario">
          <span className="scenario-label">시연</span>
          {["normal", "door", "failure"].map((m, i) => (
            <Fragment key={m}>
              {i > 0 && <span className="step-arrow" aria-hidden>›</span>}
              <button className={`step st-${m} ${d.sim === m ? "on" : ""}`} disabled={!!busy} onClick={() => act(m, () => post("sim", { mode: m }))}>
                <b>{i + 1}</b> {SIM_NAME[m]}
                <small>{d.sim === m ? "● 진행 중" : SIM_HINT[m]}</small>
              </button>
            </Fragment>
          ))}
          <button disabled={!!busy || !d.sim} onClick={() => act("off", () => post("sim", { mode: "off" }))}>
            ■ 정지
          </button>
          {d.timeScale > 1 && <span className="scenario-speed">배속 1초 = {fmtScale(d.timeScale)}</span>}
          {d.timeScale > 1 && d.status === 0 && d.lifeUsedPct > 15 && (
            <span className="scenario-speed">· 대기 중에도 배속으로 보관 기간이 흘러 수명이 줄었습니다 — 위 「새 체험 화물 만들기」로 새로 시작</span>
          )}
          <span className="spacer" />
          <a className="btn-link" href={`#cert-${a}`}>
            담보확인서
          </a>
        </div>
      )}

      <div className="stats">
        <Stat label="입고 후 최고 품온" value={d.peakTempC == null ? "—" : `${d.peakTempC.toFixed(1)}℃`} sub="입고 이후 최고값" />
        <Stat label="남은 품질 수명" value={`${d.remainingDays18}일`} sub={`-18℃ 기준 · ${d.lifeUsedPct}% 소진`} tone={d.lifeUsedPct >= 100 ? "bad" : d.lifeUsedPct >= 30 ? "warn" : ""} />
        <Stat label="품질 저하 속도" value={d.lastTempC == null ? "—" : `${d.speedVs18}배`} sub="-18℃ 대비" tone={d.speedVs18 > 1.05 ? "warn" : ""} />
        <Stat label="기준 초과 누적" value={`${d.excursionSecs}초`} sub={d.timeScale > 1 ? `허용 ${d.toleranceSecs}초 (실제 시간 · 시연 배속 환산 ${fmtHours((d.toleranceSecs * d.timeScale) / 3600)})` : `허용 ${d.toleranceSecs}초`} />
      </div>

      <div className="loan">
        <h3 className="block-title">담보가치 계산</h3>
        <div className="loan-flow">
          <Flow label="감정가" value={won(d.appraisedValue, d.krwPerUsd)} sub={usdc(d.appraisedValue)} />
          <span className="op">× 남은 수명 {d.qualityBps / 100}%</span>
          <Flow label="담보가치" value={won(d.collateralValue, d.krwPerUsd)} sub={usdc(d.collateralValue)} was={base && Math.abs(base.collateral - d.collateralValue) * d.krwPerUsd >= 10000 ? won(base.collateral, d.krwPerUsd) : null} tone={STATUS_CLASS[d.status]} />
          <span className="op">× 담보인정비율 {d.ltvBps / 100}%</span>
          <Flow label="대출한도" value={won(d.loanLimit, d.krwPerUsd)} sub={usdc(d.loanLimit)} was={base && Math.abs(base.limit - d.loanLimit) * d.krwPerUsd >= 10000 ? won(base.limit, d.krwPerUsd) : null} tone={STATUS_CLASS[d.status]} />
          <span className="op">vs</span>
          <Flow
            label={d.pledged ? "대출 잔액" : "대출 없음"}
            value={d.pledged ? won(d.loanAmount, d.krwPerUsd) : "—"}
            sub={d.pledged ? usdc(d.loanAmount) : ""}
            tone={d.marginCall ? "bad" : ""}
          />
        </div>
        <details className="model-note">
          <summary>산정 기준 · 해커톤 MVP 모델</summary>
          <ul>
            <li>남은 수명: 어종별 온도-보관기간 곡선 (FAO·Torry 지방어)</li>
            <li>담보인정 70% 정상 · 50% 주의 (측정 안 되는 손상 대비 안전마진) · 0% 이탈 (처분 회수가치는 별도)</li>
            <li>감정가 입고 시 고정 · 1 USDC = 1,400원 고정 환산</li>
            <li>보충 유예 48시간 → 미해소 시 질권 실행(토큰 이전) → 처분 정산(잔존 채무 기록) 온체인 구현 · 이자·만기 미구현 · 실제 적용 시 위판가 연동·감정평가 필요</li>
          </ul>
        </details>
        {d.status < 3 && (
          <div className="controls">
            {!d.pledged ? (
              <>
              <button
                className="primary"
                disabled={!!busy || d.loanLimit <= 0 || noData(d)}
                title={noData(d) ? "첫 품온 기록 뒤 대출 가능" : undefined}
                onClick={() => act("pledge", () => post("pledge", { loanAmountMicro: Math.floor(d.loanLimitMicro * 0.8) }))}
              >
                대출 실행 · A저축은행 {won(d.loanLimit * 0.8, d.krwPerUsd)} <small>(한도의 80%)</small>
              </button>
              {noData(d) && <span className="muted">첫 품온 기록 뒤 대출 가능 · 위 '시연' 버튼으로 시작</span>}
              </>
            ) : (
              <>
                <span className="frozen">담보 설정됨 · {d.lenderName}</span>
                <button disabled={!!busy} onClick={() => act("pledge2", () => post("pledge", { loanAmount: 500, lender: "B" }))}>
                  B캐피탈 중복 담보 시도
                </button>
                {d.marginCall && (
                  <button disabled={!!busy} onClick={() => act("topup", () => post("repay", { amountMicro: d.loanAmountMicro - d.loanLimitMicro }))}>
                    담보 보충 · 일부 상환 {won(d.loanAmount - d.loanLimit, d.krwPerUsd)} <small>({usdc(d.loanAmount - d.loanLimit)})</small>
                  </button>
                )}
                {d.timeScale !== 1 && (
                  <button disabled={!!busy} onClick={() => act("repay", () => post("repay"))}>
                    전액 상환
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      <div className="chart">
        <h3 className="block-title">품온 · 남은 품질 수명 추이</h3>
        <ResponsiveContainer width="100%" height={260}>
          <LineChart data={chart} margin={{ top: 10, right: 0, bottom: 0, left: -10 }}>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="t" tick={{ fontSize: 12, fill: "var(--muted)" }} minTickGap={50} tickFormatter={(v) => (d.timeScale > 1 ? String(v) : String(v).slice(0, 5))} />
            <YAxis yAxisId="t" domain={[(min) => Math.floor(Math.min(min, -22)), (max) => Math.ceil(Math.max(max, d.criticalTempC + 2))]} tick={{ fontSize: 11, fill: "var(--muted)" }} unit="℃" />
            <YAxis yAxisId="l" orientation="right" domain={[0, 100]} tick={{ fontSize: 11, fill: "var(--life)" }} unit="%" width={44} />
            <Tooltip formatter={(v, name) => (name === "life" ? [`${v}%`, "남은 품질 수명"] : [`${v}℃`, "품온"])} />
            <ReferenceArea yAxisId="t" y1={-60} y2={d.maxTempC} fill="#0e7490" fillOpacity={0.07} ifOverflow="hidden" />
            <ReferenceArea yAxisId="t" y1={d.criticalTempC} y2={60} fill="#d0281e" fillOpacity={0.08} ifOverflow="hidden" />
            <ReferenceLine yAxisId="t" y={d.maxTempC} stroke="var(--warn)" strokeDasharray="4 4" label={{ value: `기준 ${d.maxTempC}℃`, fill: "var(--warn)", fontSize: 11, position: "insideTopLeft" }} />
            <ReferenceLine yAxisId="t" y={d.criticalTempC} stroke="var(--bad)" strokeDasharray="4 4" label={{ value: `한계 ${d.criticalTempC}℃`, fill: "var(--bad)", fontSize: 11, position: "insideTopLeft" }} />
            {(() => {
              // 가까이 붙은 사건은 가장 심각한 것 하나만 (글자는 '방금 일어난 일'에)
              const idx = (x) => chart.findIndex((r) => r.t === x);
              const gap = Math.max(2, Math.round(chart.length * 0.04));
              const rank = { bad: 2, warn: 1, ok: 0 };
              const kept = [];
              for (const m of marks || []) {
                const x = markAt(m.ts);
                if (!x) continue;
                const near = kept.find((k) => Math.abs(idx(k.x) - idx(x)) <= gap);
                if (!near) kept.push({ x, tone: m.tone, id: m.id });
                else if ((rank[m.tone] ?? 1) > (rank[near.tone] ?? 1)) near.tone = m.tone;
              }
              return kept.map((k) => (
                <ReferenceLine key={k.id} yAxisId="t" x={k.x} stroke={k.tone === "bad" ? "var(--bad)" : k.tone === "ok" ? "var(--ok)" : "var(--warn)"} strokeWidth={2} strokeOpacity={0.7} />
              ));
            })()}
            <Line yAxisId="t" type="monotone" dataKey="temp" stroke="var(--accent)" strokeWidth={3} dot={false} isAnimationActive={false} />
            <Line yAxisId="l" type="monotone" dataKey="life" stroke="var(--life)" strokeWidth={2} strokeDasharray="6 3" dot={false} isAnimationActive={false} connectNulls />
          </LineChart>
        </ResponsiveContainer>
        <div className="legend">
          <span><i className="sw temp" /> 품온 (℃)</span>
          <span><i className="sw life" /> 남은 품질 수명 (%)</span>
          {marks && marks.length > 0 && <span><i className="sw ev" /> 사건 (문 열림·고장·대출)</span>}
        </div>
      </div>

      <details className="proof">
        <summary>블록체인 증빙 보기 · 거래증명 {((d.events?.length || 0) + (d.readingCount || 0)).toLocaleString()}건</summary>
        <div className="proof-body">
          <div className="verify">
            <button className="primary" disabled={!!busy} onClick={onVerify}>
              온도 원본 ↔ 블록체인 대조
            </button>
            {verify && (
              <span className={verify.ok ? "ok-text" : "bad-text"}>
                {verify.ok ? `✓ 위·변조 없음 (원본 ${verify.localCount}건 일치)` : `✗ 불일치 (원본 ${verify.localCount} / 체인 ${verify.chainCount})`}
              </span>
            )}
          </div>
          <div className="fin">
            <div className="fin-col">
              <h3>금융 거래 내역</h3>
              {(d.events || []).length === 0 && <p className="muted small">아직 없음</p>}
              <ul className="events">
                {[...(d.events || [])].reverse().map((e) => (
                  <li key={e.sig}>
                    <span className="mono muted">{hhmmss(e.ts)}</span> {e.text}{" "}
                    <a className="mono right" href={explorer(info, "tx", e.sig)} target="_blank" rel="noreferrer">
                      거래증명 {short(e.sig)}
                    </a>
                  </li>
                ))}
              </ul>
            </div>
            {wallets && (
              <div className="fin-col">
                <h3>지갑 잔고 (테스트 USDC)</h3>
                <ul className="events">
                  {wallets.wallets.map((w) => (
                    <li key={w.id}>
                      {w.name}
                      <b className="right">{usd(w.usdc)}</b>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
          <div className="links mono">
            <a href={explorer(info, "address", d.address)} target="_blank" rel="noreferrer">화물 계정 {short(d.address)}</a>
            <a href={explorer(info, "address", d.mint)} target="_blank" rel="noreferrer">화물 증서 토큰 {short(d.mint)}</a>
          </div>
          <table>
            <thead>
              <tr>
                <th>시각</th>
                <th>품온</th>
                <th>원본 지문(해시)</th>
                <th>거래증명</th>
              </tr>
            </thead>
            <tbody>
              {[...(d.readings || [])]
                .reverse()
                .slice(0, 12)
                .map((r) => (
                  <tr key={r.sig}>
                    <td className="mono">{hhmmss(r.ts)}</td>
                    <td className={r.tempX10 / 10 >= d.criticalTempC ? "bad-text" : r.tempX10 / 10 > d.maxTempC ? "warn-text" : ""}>{(r.tempX10 / 10).toFixed(1)}℃</td>
                    <td className="mono muted">{r.dataHash.slice(0, 12)}…</td>
                    <td className="mono">
                      <a href={explorer(info, "tx", r.sig)} target="_blank" rel="noreferrer">{short(r.sig)}</a>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          {d.status !== 3 && !d.pledged && (
            <button disabled={!!busy} onClick={() => act("release", () => post("release"))}>
              출고 (화물 증서 소각)
            </button>
          )}
        </div>
      </details>
    </>
  );
}

// ───────── 대출기관 화면 + 스트레스 테스트 ─────────
const STRESS = [
  { id: "door", name: "문 열림 30분", tempC: -15, hours: 0.5 },
  { id: "fail6", name: "냉동기 고장 6시간", tempC: -12, hours: 6 },
  { id: "outage24", name: "정전 24시간", tempC: -9, hours: 24 },
];

function stressOf(c, s) {
  // 실제 시간 기준. 품질 수명 감소 + 상태 규칙(기준 초과 누적 > 허용 또는 한계 온도 도달 → 이탈)
  const lossPct = (s.hours / (pslDays(c.pslPoints, s.tempC) * 24)) * 100;
  const quality = Math.max(0, c.qualityBps / 100 - lossPct);
  const excursion = c.excursionSecs + s.hours * 3600;
  const hit = s.tempC >= c.criticalTempC || excursion > c.toleranceSecs ? 2 : s.tempC > c.maxTempC ? 1 : 0;
  // 상태는 되돌아가지 않는다: 현재 상태보다 좋아질 수 없음
  const status = Math.max(c.status, hit);
  const ltv = [70, 50, 0][status];
  const limit = (c.appraisedValue * quality * ltv) / 10000;
  return { lossPct, status, limit, short: Math.max(0, c.loanAmount - limit) };
}

function Portfolio({ cargos, onOpen }) {
  const loans = cargos.filter((c) => c.pledged && c.lenderName === "A저축은행");
  const sum = (arr, f) => arr.reduce((s, c) => s + f(c), 0);
  const calls = loans.filter((c) => c.marginCall);
  // 온도 기록이 없는 화물은 평가 전: 한도 합계·평균 수명·스트레스 테스트에서 뺀다
  const rated = loans.filter((c) => !noData(c));
  const unrated = loans.length - rated.length;
  const avgLife = rated.length ? sum(rated, (c) => 100 - c.lifeUsedPct) / rated.length : null;
  return (
    <section className="portfolio">
      <div className="port-head">
        <div>
          <div className="hero-k">대출기관 화면</div>
          <h2>A저축은행 · 냉동 수산물 담보대출 현황</h2>
        </div>
        <span className={`port-flag ${calls.length ? "bad" : "ok"}`}>{calls.length ? `⚠ 담보 보충 필요 ${calls.length}건` : "✓ 전 담보 정상"}</span>
      </div>
      <div className="kpis">
        <Stat label="담보 화물" value={`${loans.length}건`} sub={`${sum(loans, (c) => c.weightKg).toLocaleString()}kg`} />
        <Stat label="대출 잔액 합계" value={won(sum(loans, (c) => c.loanAmount))} sub={usdc(sum(loans, (c) => c.loanAmount))} tone="key" />
        <Stat label="현재 대출한도 합계" value={won(sum(rated, (c) => c.loanLimit))} sub={unrated ? `평가 전 ${unrated}건 제외` : usdc(sum(rated, (c) => c.loanLimit))} />
        <Stat label="담보 보충 필요" value={`${calls.length}건`} sub={calls.length ? `부족 ${won(sum(calls, (c) => c.loanAmount - c.loanLimit))}` : "없음"} tone={calls.length ? "bad" : "ok"} />
        <Stat label="평균 남은 품질 수명" value={avgLife == null ? "—" : `${avgLife.toFixed(1)}%`} />
      </div>
      <div className="elig">
        <h3>담보 적격성 점검</h3>
        <ul>
          <li className="ok">✓ 토큰 이중담보 차단 <small>질권 설정 시 화물 토큰 동결 (온체인)</small></li>
          <li className="ok">✓ 온도 기록 위변조 방지 <small>해시체인 · 원본 대조 (온체인)</small></li>
          <li className="ok">✓ 품질 연동 한도 자동 재평가 <small>측정마다 담보가치 재계산 (온체인)</small></li>
          <li className="ext">○ 실물 입고·보관 확인 <small>창고 검수·보관증 연동 필요 (오프체인)</small></li>
          <li className="ext">○ 법적 담보권 설정 <small>양도담보·질권 계약 별도 (오프체인)</small></li>
        </ul>
      </div>
      {loans.length === 0 ? (
        <p className="muted">대출한 화물 없음 · 화물 보기에서 대출 실행</p>
      ) : (
        <>
          <table>
            <thead>
              <tr>
                <th>화물</th>
                <th>상태</th>
                <th>품온</th>
                <th>남은 수명</th>
                <th>대출 잔액</th>
                <th>대출한도</th>
                <th>보충 필요</th>
              </tr>
            </thead>
            <tbody>
              {loans.map((c) => (
                <tr key={c.address} className={c.marginCall ? "row-bad" : ""} onClick={() => onOpen(c.address)} style={{ cursor: "pointer" }}>
                  <td>
                    {c.product} <span className="muted small">{c.warehouse}</span>
                  </td>
                  <td className={noData(c) ? "muted" : ["ok-text", "warn-text", "bad-text", ""][c.status]}>{stName(c)}{isStale(c) ? " · 측정 중단" : ""}</td>
                  <td>{c.lastTempC == null ? "—" : `${c.lastTempC.toFixed(1)}℃`}</td>
                  <td>{noData(c) ? "—" : `${(100 - c.lifeUsedPct).toFixed(1)}%`}</td>
                  <td>{won(c.loanAmount)}</td>
                  <td>{noData(c) ? "평가 전" : won(c.loanLimit)}</td>
                  <td className={c.marginCall ? "bad-text" : noData(c) ? "warn-text" : "muted"}>{c.marginCall ? won(c.loanAmount - c.loanLimit) : noData(c) ? "평가 대기" : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h3 className="sec-title">스트레스 테스트 · 사고가 나면 담보는?</h3>
          <table className="stress">
            <thead>
              <tr>
                <th>시나리오</th>
                <th>판정 (화물 수)</th>
                <th>대출한도 합계</th>
                <th>한도 감소</th>
                <th>보충 필요액</th>
              </tr>
            </thead>
            <tbody>
              {(() => {
                const nowLimit = sum(rated, (c) => c.loanLimit);
                const counts = (arr) =>
                  [0, 1, 2]
                    .map((k) => [k, arr.filter((x) => x === k).length])
                    .filter(([, n]) => n)
                    .map(([k, n]) => (
                      <span key={k} className={["ok-text", "warn-text", "bad-text"][k]}>
                        {["정상", "주의", "이탈"][k]} {n}{" "}
                      </span>
                    ));
                return [
                  <tr key="now" className="now-row">
                    <td>
                      <b>현재</b> <span className="muted small">(사고 전)</span>
                    </td>
                    <td>{counts(rated.map((c) => c.status))}</td>
                    <td>{won(nowLimit)}</td>
                    <td className="muted">—</td>
                    <td className={sum(rated, (c) => Math.max(0, c.loanAmount - c.loanLimit)) > 0 ? "bad-text" : "muted"}>{won(sum(rated, (c) => Math.max(0, c.loanAmount - c.loanLimit)))}</td>
                  </tr>,
                  ...STRESS.map((s) => {
                    const r = rated.map((c) => stressOf(c, s));
                    if (!r.length) return null;
                    const lim = sum(r, (x) => x.limit);
                    return (
                      <tr key={s.id}>
                        <td>
                          <b>{s.name}</b> <span className="muted small">({s.tempC}℃)</span>
                        </td>
                        <td>{counts(r.map((x) => x.status))}</td>
                        <td>{won(lim)}</td>
                        <td className={nowLimit - lim > 0 ? "warn-text" : "muted"}>{nowLimit - lim > 0 ? `▼${won(nowLimit - lim)}` : "—"}</td>
                        <td className={sum(r, (x) => x.short) > 0 ? "bad-text" : "muted"}>{won(sum(r, (x) => x.short))}</td>
                      </tr>
                    );
                  }),
                ];
              })()}
            </tbody>
          </table>
          {(() => {
            const byWh = {};
            for (const c of rated) byWh[c.warehouse] = (byWh[c.warehouse] || 0) + c.loanAmount;
            const tot = sum(rated, (c) => c.loanAmount);
            const top = Object.entries(byWh).sort((a, b) => b[1] - a[1])[0];
            return top && tot > 0 ? (
              <p className="conc">
                창고 집중도 · <b>{top[0]}</b> 대출 잔액의 <b>{Math.round((top[1] / tot) * 100)}%</b> — 같은 창고 화물은 정전·고장을 함께 맞음 · 아래 시나리오는 전 화물 동시 발생(최악) 가정
              </p>
            ) : null;
          })()}
          <p className="muted small">시나리오는 실제 시간 기준 · 현재 상태보다 좋아지지 않음(이력 유지) · 품질 손실은 작아도 한계 온도 도달·허용 시간 초과 시 담보인정 0% 규칙으로 보충 요청 · 감정가·환율 변동은 미반영{unrated ? ` · 온도 기록 없는 화물 ${unrated}건은 제외` : ""}</p>
        </>
      )}
    </section>
  );
}

// ───────── 담보확인서 (인쇄용) ─────────
function Certificate({ addr }) {
  const [c, setC] = useState(null);
  const [v, setV] = useState(null);
  const [info, setInfo] = useState(null);
  const [qr, setQr] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    api("/api/info").then(setInfo).catch(() => {});
    api(`/api/cargos/${addr}`).then(setC).catch((e) => setErr(e.message));
    api(`/api/cargos/${addr}/verify`).then(setV).catch(() => {});
    QRCode.toDataURL(location.href, { margin: 1, width: 180 }).then(setQr).catch(() => {});
  }, [addr]);
  if (err) return <div className="cert"><p className="bad-text">{err}</p></div>;
  if (!c) return <div className="cert"><p className="muted">불러오는 중…</p></div>;
  const rows = [
    ["화물", `${c.product} · ${c.weightKg.toLocaleString()}kg`],
    ["보관 창고", c.warehouse],
    ["입고 등록", ymdhm(c.createdTs)],
    ["현재 상태", `${stName(c)}${isStale(c) ? " (측정 중단)" : ""}`],
    ["현재 품온 / 최고 품온", c.lastTempC == null ? "—" : `${c.lastTempC.toFixed(1)}℃ / ${c.peakTempC.toFixed(1)}℃`],
    ["남은 품질 수명", `${c.remainingDays18}일 (-18℃ 기준, ${c.lifeUsedPct}% 소진)`],
    ["감정가", `${won(c.appraisedValue, c.krwPerUsd)} (${usdc(c.appraisedValue)})`],
    ["담보가치", noData(c) ? "평가 전 (온도 기록 없음)" : `${won(c.collateralValue, c.krwPerUsd)} (${usdc(c.collateralValue)})`],
    ["담보인정비율", noData(c) ? "—" : `${c.ltvBps / 100}%`],
    ["대출한도", noData(c) ? "평가 전" : `${won(c.loanLimit, c.krwPerUsd)} (${usdc(c.loanLimit)})`],
    ["질권자 / 대출 잔액", c.pledged ? `${c.lenderName} / ${won(c.loanAmount, c.krwPerUsd)}` : "설정 없음"],
    ["온도 기록", `${c.readingCount}건`],
    ["기록 무결성", noData(c) ? "검증할 기록 없음" : v ? (v.ok ? "✓ 원본과 블록체인 기록 일치" : "✗ 불일치") : "확인 중"],
  ];
  return (
    <div className="cert">
      <div className="cert-head">
        <div>
          <p className="muted small">프로즌체인 · Solana Devnet (시연용 테스트 데이터)</p>
          <h1>담보물 확인서</h1>
          <p className="muted small">발급 {new Date().toLocaleString("ko-KR", { hour12: false })}</p>
        </div>
        {qr && <img src={qr} alt="이 확인서 주소 QR" width="120" height="120" />}
      </div>
      <table className="cert-table">
        <tbody>
          {rows.map(([k, val]) => (
            <tr key={k}>
              <th>{k}</th>
              <td>{val}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mono small cert-hash">
        화물 계정 <a href={explorer(info, "address", c.address)}>{c.address}</a>
        <br />
        기록 지문 {c.logHash}
      </p>
      <div className="row no-print">
        <a className="btn-link" href="#">← 대시보드</a>
        <button className="primary" onClick={() => print()}>인쇄 · PDF 저장</button>
      </div>
    </div>
  );
}

// ───────── 작은 부품 ─────────
// 값이 바뀌면 잠깐 강조 (시연 중 변화가 눈에 띄게)
function Flash({ value, className, children }) {
  const [k, setK] = useState(0);
  const prev = React.useRef(value);
  useEffect(() => {
    if (prev.current !== value) {
      prev.current = value;
      setK((x) => x + 1);
    }
  }, [value]);
  return (
    <div key={k} className={`${className} ${k ? "flash" : ""}`}>
      {children}
    </div>
  );
}

function Flow({ label, value, tone, sub, was }) {
  return (
    <div className={`flow ${tone || ""}`}>
      <div className="muted small">{label}</div>
      {was && <div className="flow-was">{was}</div>}
      <div className="flow-v">{value}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}

function Stat({ label, value, sub, tone }) {
  return (
    <div className={`stat ${tone || ""}`}>
      <div className="muted">{label}</div>
      <div className="stat-v">{value}</div>
      {sub && <div className="muted small">{sub}</div>}
    </div>
  );
}

function fmtScale(s) {
  if (s % 86400 === 0) return `${s / 86400}일`;
  if (s % 3600 === 0) return `${s / 3600}시간`;
  if (s % 60 === 0) return `${s / 60}분`;
  return `${s}초`;
}

function RegisterForm({ onClose, onSubmit, busy }) {
  const [f, setF] = useState({
    product: "냉동 고등어",
    warehouse: "감천항 1창고",
    weightKg: 1000,
    appraisedValue: 10000000,
    maxTempC: -18,
    criticalTempC: -12,
    toleranceSecs: 45,
    fishType: "fatty",
    timeScale: 21600,
  });
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === "number" ? Number(e.target.value) : e.target.value });
  return (
    <div className="modal-bg" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); onSubmit(f); }}>
        <h2>냉동 화물 입고 등록</h2>
        <p className="muted small">1kg = 화물 증서 1개 발행</p>
        <label>품목 <input value={f.product} onChange={set("product")} maxLength={10} /></label>
        <label>창고 <input value={f.warehouse} onChange={set("warehouse")} maxLength={10} /></label>
        <div className="row">
          <label>중량(kg) <input type="number" value={f.weightKg} onChange={set("weightKg")} min={1} /></label>
          <label>감정가(원) <input type="number" value={f.appraisedValue} onChange={set("appraisedValue")} min={0} /></label>
        </div>
        <div className="row">
          <label>기준 온도(℃) <input type="number" step="0.1" value={f.maxTempC} onChange={set("maxTempC")} /></label>
          <label>한계 온도(℃) <input type="number" step="0.1" value={f.criticalTempC} onChange={set("criticalTempC")} /></label>
          <label>허용 초과(초) <input type="number" value={f.toleranceSecs} onChange={set("toleranceSecs")} min={0} /></label>
        </div>
        <div className="row">
          <label>
            품목군
            <select value={f.fishType} onChange={(e) => setF({ ...f, fishType: e.target.value })}>
              <option value="fatty">지방어 (고등어·청어)</option>
              <option value="lean">흰살생선 (대구·명태)</option>
            </select>
          </label>
          <label>
            시간 배속
            <select value={f.timeScale} onChange={(e) => setF({ ...f, timeScale: Number(e.target.value) })}>
              <option value={21600}>시연: 1초 = 6시간</option>
              <option value={3600}>시연: 1초 = 1시간</option>
              <option value={1}>실제 시간</option>
            </select>
          </label>
        </div>
        <p className="muted small">-18℃ 초과 → 주의(담보인정비율 50%) · -12℃ 도달 → 이탈(0%)</p>
        <div className="row end">
          <button type="button" onClick={onClose}>취소</button>
          <button className="primary" disabled={!!busy}>{busy === "register" ? "등록 중…" : "등록"}</button>
        </div>
      </form>
    </div>
  );
}
