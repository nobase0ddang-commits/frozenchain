import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ReferenceLine,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";

const STATUS_CLASS = ["ok", "warn", "bad", "done"];
const won = (n) => (n == null ? "-" : n.toLocaleString("ko-KR") + "원");
const short = (s) => (s ? s.slice(0, 4) + "…" + s.slice(-4) : "");
const hhmmss = (ts) => new Date(ts * 1000).toLocaleTimeString("ko-KR", { hour12: false });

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

export default function App() {
  const [info, setInfo] = useState(null);
  const [cargos, setCargos] = useState([]);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [verify, setVerify] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");

  const loadList = useCallback(async () => {
    try {
      // 출고(소각)된 화물은 목록에서 숨김
      const list = (await api("/api/cargos")).filter((c) => c.status !== 3);
      setCargos(list);
      setSelected((s) => s || list[0]?.address || null);
    } catch (e) {
      console.warn("목록 갱신 실패", e.message); // 주기 갱신 실패는 다음 갱신에서 회복
    }
  }, []);

  const loadDetail = useCallback(async () => {
    if (!selected) return;
    try {
      setDetail(await api(`/api/cargos/${selected}`));
    } catch (e) {
      console.warn("상세 갱신 실패", e.message);
    }
  }, [selected]);

  useEffect(() => {
    api("/api/info").then(setInfo).catch((e) => setErr(e.message));
    loadList();
    const t = setInterval(loadList, 3000);
    return () => clearInterval(t);
  }, [loadList]);

  useEffect(() => {
    setVerify(null);
    loadDetail();
    const t = setInterval(loadDetail, 2000);
    return () => clearInterval(t);
  }, [loadDetail]);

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

  const setSim = (mode) => act(mode, () => api(`/api/cargos/${selected}/sim`, { method: "POST", body: { mode } }));

  const runVerify = () =>
    act("verify", async () => {
      setVerify(await api(`/api/cargos/${selected}/verify`));
    });

  const chart = useMemo(
    () => (detail?.readings || []).slice(-120).map((r) => ({ t: hhmmss(r.ts), temp: r.tempX10 / 10 })),
    [detail]
  );

  return (
    <div className="app">
      <header>
        <div className="brand">
          <span className="logo">❄</span>
          <div>
            <h1>프로즌체인</h1>
            <p>부산 냉동화물 품온 증명 RWA · Solana</p>
          </div>
        </div>
        <div className="net">
          {info && (
            <>
              <span className="pill">{info.rpc.includes("devnet") ? "Devnet" : info.rpc.includes("127.0.0.1") || info.rpc.includes("localhost") ? "Localnet" : "RPC"}</span>
              <a href={explorer(info, "address", info.programId)} target="_blank" rel="noreferrer" className="mono">
                프로그램 {short(info.programId)}
              </a>
              <span className="mono muted">운영자 {info.balanceSol?.toFixed(2)} SOL</span>
            </>
          )}
        </div>
      </header>

      {err && (
        <div className="error" onClick={() => setErr("")}>
          {err} <span className="muted">(눌러서 닫기)</span>
        </div>
      )}

      <main>
        <aside>
          <div className="aside-head">
            <h2>보관 화물 {cargos.length}</h2>
            <button className="primary" onClick={() => setShowForm(true)}>
              + 입고 등록
            </button>
          </div>
          {cargos.length === 0 && <p className="muted empty">등록된 화물이 없습니다. 입고 등록으로 시작하세요.</p>}
          {cargos.map((c) => (
            <button
              key={c.address}
              className={`card ${selected === c.address ? "sel" : ""}`}
              onClick={() => setSelected(c.address)}
            >
              <div className="card-top">
                <strong>{c.product}</strong>
                <span className={`badge ${STATUS_CLASS[c.status]}`}>{c.statusName}</span>
              </div>
              <div className="card-mid muted">
                {c.warehouse} · {c.weightKg.toLocaleString()}kg
              </div>
              <div className="card-bot">
                <span className="temp">{c.lastTempC == null ? "—" : `${c.lastTempC.toFixed(1)}℃`}</span>
                <span className="muted">대출한도 {won(c.loanLimit)}</span>
              </div>
              {c.pledged && <div className={`sim-tag ${c.marginCall ? "bad-text" : ""}`}>🔒 질권 설정{c.marginCall ? " · 담보 보충 요청" : ""}</div>}
              {c.sim && <div className="sim-tag">시뮬레이터: {SIM_NAME[c.sim]}</div>}
            </button>
          ))}
        </aside>

        <section className="detail">
          {!detail ? (
            <p className="muted empty">화물을 선택하세요.</p>
          ) : (
            <>
              <div className="detail-head">
                <div>
                  <h2>
                    {detail.product} <span className="muted">· {detail.warehouse}</span>
                  </h2>
                  <div className="links mono">
                    <a href={explorer(info, "address", detail.address)} target="_blank" rel="noreferrer">
                      화물 계정 {short(detail.address)}
                    </a>
                    <a href={explorer(info, "address", detail.mint)} target="_blank" rel="noreferrer">
                      토큰 {short(detail.mint)} ({detail.weightKg.toLocaleString()}개 = {detail.weightKg.toLocaleString()}kg)
                    </a>
                  </div>
                </div>
                <span className={`badge big ${STATUS_CLASS[detail.status]}`}>{detail.statusName}</span>
              </div>

              <div className="stats">
                <Stat
                  label="현재 품온"
                  value={detail.lastTempC == null ? "—" : `${detail.lastTempC.toFixed(1)}℃`}
                  sub={detail.peakTempC == null ? null : `최고 ${detail.peakTempC.toFixed(1)}℃`}
                />
                <Stat
                  label="남은 품질 수명"
                  value={`${detail.remainingDays18}일`}
                  sub={`-18℃ 보관 기준 · ${detail.lifeUsedPct}% 소진`}
                  tone={detail.lifeUsedPct >= 30 ? "warn" : ""}
                />
                <Stat
                  label="수명 소진 속도"
                  value={detail.lastTempC == null ? "—" : `${detail.speedVs18}배`}
                  sub="-18℃ 대비 (지금 온도)"
                  tone={detail.speedVs18 > 1.05 ? "warn" : ""}
                />
                <Stat
                  label="기준 초과 누적"
                  value={`${detail.excursionSecs}초`}
                  sub={`허용 ${detail.toleranceSecs}초 · 체인 기록 ${detail.readingCount}건`}
                />
              </div>
              {detail.timeScale > 1 && (
                <p className="scale-note">
                  시연 배속: 실제 1초 = {fmtScale(detail.timeScale)} · 품질 수명 근거: Torry Research Station(FAO) 냉동 생선 품질 유지 기간{" "}
                  {detail.pslPoints.map((p) => `${p.tempC}℃ ${p.days}일`).join(" / ")}
                </p>
              )}

              <div className="loan">
                <div className="loan-flow">
                  <Flow label="감정가" value={won(detail.appraisedValue)} />
                  <span className="op">× 남은 수명 {detail.qualityBps / 100}%</span>
                  <Flow label="담보가치" value={won(detail.collateralValue)} tone={STATUS_CLASS[detail.status]} />
                  <span className="op">× LTV {detail.ltvBps / 100}%</span>
                  <Flow label="대출한도" value={won(detail.loanLimit)} tone={STATUS_CLASS[detail.status]} />
                  <span className="op">vs</span>
                  <Flow
                    label={detail.pledged ? "대출 잔액" : "대출 없음"}
                    value={detail.pledged ? won(detail.loanAmount) : "—"}
                    tone={detail.marginCall ? "bad" : ""}
                  />
                </div>
                {detail.marginCall && (
                  <div className="margin">
                    ⚠ 담보 보충 요청 — 대출 잔액이 대출한도를 {won(detail.loanAmount - detail.loanLimit)} 초과했습니다. 대출기관에 자동 통보됨
                  </div>
                )}
                {detail.status !== 3 && (
                  <div className="controls">
                    {!detail.pledged ? (
                      <button
                        className="primary"
                        disabled={!!busy || detail.loanLimit <= 0}
                        onClick={() =>
                          act("pledge", () =>
                            api(`/api/cargos/${selected}/pledge`, { method: "POST", body: { loanAmount: detail.loanLimit } })
                          )
                        }
                      >
                        A저축은행 대출 실행 · 질권 설정 ({won(detail.loanLimit)})
                      </button>
                    ) : (
                      <>
                        <span className="frozen">
                          🔒 토큰 동결됨 · {detail.lenderName} {short(detail.lender)}
                        </span>
                        <button
                          disabled={!!busy}
                          onClick={() =>
                            act("pledge2", () =>
                              api(`/api/cargos/${selected}/pledge`, {
                                method: "POST",
                                body: { loanAmount: 1000000, lender: "B" },
                              })
                            )
                          }
                        >
                          B캐피탈이 같은 화물로 대출 시도 (이중담보)
                        </button>
                        <button disabled={!!busy} onClick={() => act("repay", () => api(`/api/cargos/${selected}/repay`, { method: "POST" }))}>
                          상환 확인 · 동결 해제
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              <div className="chart">
                <ResponsiveContainer width="100%" height={260}>
                  <LineChart data={chart} margin={{ top: 10, right: 20, bottom: 0, left: -10 }}>
                    <CartesianGrid stroke="var(--grid)" vertical={false} />
                    <XAxis dataKey="t" tick={{ fontSize: 11, fill: "var(--muted)" }} minTickGap={40} />
                    <YAxis
                      domain={[(min) => Math.floor(Math.min(min, -22)), (max) => Math.ceil(Math.max(max, detail.criticalTempC + 2))]}
                      tick={{ fontSize: 11, fill: "var(--muted)" }}
                      unit="℃"
                    />
                    <Tooltip formatter={(v) => [`${v}℃`, "품온"]} />
                    <ReferenceLine y={detail.maxTempC} stroke="var(--warn)" strokeDasharray="4 4" label={{ value: `기준 ${detail.maxTempC}℃`, fill: "var(--warn)", fontSize: 11, position: "insideTopRight" }} />
                    <ReferenceLine y={detail.criticalTempC} stroke="var(--bad)" strokeDasharray="4 4" label={{ value: `한계 ${detail.criticalTempC}℃`, fill: "var(--bad)", fontSize: 11, position: "insideTopRight" }} />
                    <Line type="monotone" dataKey="temp" stroke="var(--accent)" strokeWidth={2} dot={false} isAnimationActive={false} />
                  </LineChart>
                </ResponsiveContainer>
              </div>

              {detail.status !== 3 && (
                <div className="controls">
                  <span className="muted">센서 시뮬레이터</span>
                  {["normal", "door", "failure"].map((m) => (
                    <button key={m} className={detail.sim === m ? "on" : ""} disabled={!!busy} onClick={() => setSim(m)}>
                      {SIM_NAME[m]}
                    </button>
                  ))}
                  <button disabled={!!busy || !detail.sim} onClick={() => setSim("off")}>
                    정지
                  </button>
                  <span className="spacer" />
                  <button disabled={!!busy} onClick={() => act("release", () => api(`/api/cargos/${selected}/release`, { method: "POST" }))}>
                    출고 (토큰 소각)
                  </button>
                </div>
              )}

              <div className="verify">
                <button className="primary" disabled={!!busy} onClick={runVerify}>
                  원본 기록 ↔ 체인 해시 검증
                </button>
                {verify && (
                  <span className={verify.ok ? "ok-text" : "bad-text"}>
                    {verify.ok
                      ? `✓ 원본 ${verify.localCount}건이 체인 해시와 일치합니다 (위·변조 없음)`
                      : `✗ 불일치 — 원본 ${verify.localCount}건 / 체인 ${verify.chainCount}건${verify.firstBadRow >= 0 ? `, ${verify.firstBadRow + 1}번째 기록 변조` : ""}`}
                  </span>
                )}
              </div>

              <table>
                <thead>
                  <tr>
                    <th>시각</th>
                    <th>품온</th>
                    <th>원본 해시</th>
                    <th>트랜잭션</th>
                  </tr>
                </thead>
                <tbody>
                  {[...(detail.readings || [])]
                    .reverse()
                    .slice(0, 30)
                    .map((r) => (
                      <tr key={r.sig}>
                        <td className="mono">{hhmmss(r.ts)}</td>
                        <td className={r.tempX10 / 10 >= detail.criticalTempC ? "bad-text" : r.tempX10 / 10 > detail.maxTempC ? "warn-text" : ""}>
                          {(r.tempX10 / 10).toFixed(1)}℃
                        </td>
                        <td className="mono muted">{r.dataHash.slice(0, 12)}…</td>
                        <td className="mono">
                          <a href={explorer(info, "tx", r.sig)} target="_blank" rel="noreferrer">
                            {short(r.sig)}
                          </a>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </>
          )}
        </section>
      </main>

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
  );
}

const SIM_NAME = { normal: "정상 보관", door: "문 열림", failure: "냉동기 고장" };

function Flow({ label, value, tone }) {
  return (
    <div className={`flow ${tone || ""}`}>
      <div className="muted small">{label}</div>
      <div className="flow-v">{value}</div>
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
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit(f);
        }}
      >
        <h2>냉동 화물 입고 등록</h2>
        <p className="muted small">등록하면 화물 계정이 만들어지고 1kg당 토큰 1개가 발행됩니다.</p>
        <label>
          품목 <input value={f.product} onChange={set("product")} maxLength={10} />
        </label>
        <label>
          창고 <input value={f.warehouse} onChange={set("warehouse")} maxLength={10} />
        </label>
        <div className="row">
          <label>
            중량(kg) <input type="number" value={f.weightKg} onChange={set("weightKg")} min={1} />
          </label>
          <label>
            감정가(원) <input type="number" value={f.appraisedValue} onChange={set("appraisedValue")} min={0} />
          </label>
        </div>
        <div className="row">
          <label>
            기준 온도(℃) <input type="number" step="0.1" value={f.maxTempC} onChange={set("maxTempC")} />
          </label>
          <label>
            한계 온도(℃) <input type="number" step="0.1" value={f.criticalTempC} onChange={set("criticalTempC")} />
          </label>
          <label>
            허용 초과(초) <input type="number" value={f.toleranceSecs} onChange={set("toleranceSecs")} min={0} />
          </label>
        </div>
        <div className="row">
          <label>
            품목군 (품질 수명 기준)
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
        <p className="muted small">
          온도별 품질 수명(Torry/FAO)을 기준으로, 그 온도에서 보낸 시간만큼 남은 수명이 줄고 담보가치가 함께 줄어듭니다.
          기준 온도(-18℃, 식품공전)를 넘으면 <b>주의</b>(담보인정 70→50%), 한계 온도(-12℃, Codex 냉동식품 실무규범)에 닿거나
          초과 시간이 허용치를 넘으면 <b>이탈</b>(0%)로 자동 전환됩니다.
        </p>
        <div className="row end">
          <button type="button" onClick={onClose}>
            취소
          </button>
          <button className="primary" disabled={!!busy}>
            {busy === "register" ? "등록 중…" : "등록 (온체인)"}
          </button>
        </div>
      </form>
    </div>
  );
}
