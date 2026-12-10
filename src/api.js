import { supabase } from './supabase.js'
import { CORE_STRATEGY_IDS } from './strategyNames.js'
import { monthsBetween, monthStartIso, nextMonth, kstMonth, monthlyResults, monthlyRow } from './coreMonthly.js'

// timestamptz(UTC) → 'YYYY-MM-DD HH:MM' KST
function toKst(ts) {
  const kst = new Date(new Date(ts).getTime() + 9 * 3600 * 1000)
  return kst.toISOString().slice(0, 16).replace('T', ' ')
}

// ── 운용 기록 시작 시각 ─────────────────────────────────────────
// config(id=2).data.live_since — 새 장부로 실거래를 시작한 시각 (백엔드 kis_client.py --init-ledger 가 기록).
// 이보다 앞선 거래·수익률·스캔·리포트(가상 매매 시절)는 화면에서 뺀다. 데이터는 지우지 않는다.
// 값이 없으면 null → 전체 기록을 그대로 보여 준다.
const LIVE_SINCE_TTL = 5 * 60 * 1000
let liveSinceCache = { at: 0, promise: null }

// 시간대가 없는 값('2026-12-04', '2026-12-04T09:00')은 한국 시간으로 본다 (백엔드와 같은 규칙)
export function parseLiveSince(v) {
  if (!v) return null
  let str = String(v).trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) str += 'T00:00:00'
  if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(str)) str += '+09:00'
  const d = new Date(str)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

// 운영 제어값 — config(id=2).data: live_since · trading_halt · principal(원금) · cash_flows(입출금 내역). 행이 없으면 {}
// 조회에 실패하면 예외 — 조용히 전체 기록을 보여 주면 가려 둔 기록이 다시 섞여 보인다.
export function fetchControl() {
  if (!liveSinceCache.promise || Date.now() - liveSinceCache.at > LIVE_SINCE_TTL) {
    const promise = supabase.from('config').select('data').eq('id', 2).limit(1)
      .then(({ data, error }) => {
        if (error) throw error
        return data?.[0]?.data ?? {}
      })
    promise.catch(() => { if (liveSinceCache.promise === promise) liveSinceCache = { at: 0, promise: null } })
    liveSinceCache = { at: Date.now(), promise }
  }
  return liveSinceCache.promise
}

// ISO 문자열(UTC) 또는 null
export function fetchLiveSince() {
  return fetchControl().then(c => parseLiveSince(c.live_since))
}

// since 가 있으면 그 시각 이후 행만
function sinceFilter(query, column, since) {
  return since ? query.gte(column, since) : query
}

// UTC ISO → KST 날짜 'YYYY-MM-DD'
function kstDate(iso) {
  return new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10)
}

const EMPTY_SUMMARY = { total_asset: 0, total_pnl: 0, total_pnl_pct: 0, total_eval: 0, kr_eval: 0, us_eval: 0, cash: 0, usd_rate: null }

// 원금과 입출금 내역 — 봇이 계좌 입금·출금을 감지해 원금에 반영한 기록(applied)만. 값이 없으면 principal 은 null
function capitalOf(control) {
  const principal = Number(control.principal)
  return {
    principal: Number.isFinite(principal) && principal > 0 ? principal : null,
    cash_flows: (control.cash_flows ?? []).filter(f => f.applied === true).slice().reverse(),
  }
}

export async function fetchPortfolio() {
  const control = await fetchControl()
  const since = parseLiveSince(control.live_since)
  const { data: rows, error } = await sinceFilter(
    supabase.from('portfolio_snapshots').select('*'), 'snapshotted_at', since)
    .order('snapshotted_at', { ascending: false })
    .limit(1)
  if (error) throw error
  const data = rows?.[0]
  // 새 장부로 시작한 뒤 첫 스냅샷이 아직 없음 — 예전 장부를 보여 주지 않고 빈 상태로
  if (!data) return { empty: true, live_since: since, ...capitalOf(control), summary: { ...EMPTY_SUMMARY }, regime: null, snapshotted_at: null, positions: [] }
  const positions = (data.positions ?? []).map(p => ({
    ...p,
    market:        p.market ?? 'KR',
    current_price: p.current_price ?? p.avg_price ?? 0,
    eval_amount:   p.eval_amount   ?? (p.shares * (p.avg_price ?? 0)),
    pnl:           p.pnl           ?? 0,
    pnl_pct:       p.pnl_pct       ?? 0,
    peak_pnl_pct:  p.peak_pnl_pct  ?? 0,
  }))

  const krPositions = positions.filter(p => p.market !== 'US')
  const usPositions = positions.filter(p => p.market === 'US')
  const krEval = krPositions.reduce((sum, p) => sum + (p.eval_amount ?? 0), 0)
  const usEval = usPositions.reduce((sum, p) => sum + (p.eval_amount ?? 0), 0)

  return {
    summary: {
      total_asset:   data.total_asset,
      total_pnl:     data.total_pnl,
      total_pnl_pct: data.total_pnl_pct,
      total_eval:    data.total_eval,
      kr_eval:       krEval,
      us_eval:       usEval,
      cash:          data.cash,
      usd_rate:      data.usd_rate != null ? Number(data.usd_rate) : null,
    },
    regime: data.regime ?? null,
    snapshotted_at: data.snapshotted_at,
    positions,
    live_since: since,
    ...capitalOf(control),
  }
}

export async function fetchTrades() {
  const since = await fetchLiveSince()
  const { data, error } = await sinceFilter(supabase.from('trades').select('*'), 'traded_at', since)
    .order('traded_at', { ascending: true })
  if (error) throw error
  return data.map(t => ({
    date:     toKst(t.traded_at),
    // 손절은 action 이 sell 로 같고 exit_reason 으로만 구분된다
    type:     t.exit_reason === 'stop_loss' ? 'STOP' : t.action.toUpperCase(),
    reason:   t.exit_reason ?? null,
    code:     t.ticker,
    name:     t.name,
    shares:   t.qty,
    price:    t.price,
    amount:   t.amount,
    pnl:      t.pnl,
    pnl_pct:  t.pnl_pct,
    strategy: t.strategy,
    market:   t.market ?? 'KR',
  }))
}

export async function fetchScans() {
  const since = await fetchLiveSince()
  const { data, error } = await sinceFilter(supabase.from('scan_history').select('*'), 'scanned_at', since)
    .order('scanned_at', { ascending: false })
    .limit(40)   // 장 중 즉시 매수 기록이 섞이므로 넉넉히
  if (error) throw error
  return data
}

// id=1 KR, id=2 US 대기 주문
export async function fetchPending() {
  const { data, error } = await supabase
    .from('pending_orders')
    .select('id, data')
    .in('id', [1, 2])
  if (error) throw error
  return Object.assign({}, ...(data ?? []).map(r => r.data ?? {}))
}

export async function fetchSnapshotHistory() {
  // daily_pnl_history RPC: 날짜별(KST) 마지막 스냅샷만 집계해 반환 (오름차순)
  // 기존 .limit(500) 방식은 오래된 500개만 가져와 차트가 초기 며칠에서 끊겼음
  const since = await fetchLiveSince()
  const { data, error } = await supabase.rpc('daily_pnl_history')
  if (error) throw error
  let rows = data ?? []
  if (since) {
    // 날짜별 마지막 스냅샷이라 시작일 당일은 가려야 할 수 있다 — 장 마감(15:30 KST) 뒤에 새 장부를 시작했다면
    // 그날의 마지막 스냅샷은 예전 장부 것일 수 있으므로 다음 날부터 그린다
    const startDay = kstDate(since)
    const startedAfterClose = new Date(new Date(since).getTime() + 9 * 3600 * 1000).toISOString().slice(11, 16) >= '15:30'
    rows = rows.filter(d => (startedAfterClose ? d.snap_date > startDay : d.snap_date >= startDay))
  }
  const result = rows.map(d => ({
    date: d.snap_date,
    pnl_pct: Math.round(Number(d.pnl_pct) * 100) / 100,
  }))
  // 차트가 0%에서 시작하도록 첫 데이터 하루 전 날짜에 0 포인트 추가
  if (result.length > 0) {
    const firstDate = new Date(result[0].date)
    firstDate.setDate(firstDate.getDate() - 1)
    result.unshift({ date: firstDate.toISOString().slice(0, 10), pnl_pct: 0 })
  }
  return result
}

// 카드 렌더링용 — active 전략만 (gate·filter 포함)
export async function fetchStrategies() {
  const { data, error } = await supabase
    .from('strategies')
    .select('*')
    .eq('is_active', true)
    .order('priority', { ascending: true })
  if (error) throw error
  return data ?? []
}

// 레이블·버전 맵용 — type='strategy' 전체 (비활성 포함, 통계 표시에 필요)
export async function fetchStrategyMeta() {
  const { data } = await supabase
    .from('strategies')
    .select('id, name, version')
    .eq('type', 'strategy')
    .order('priority', { ascending: true })
  return data ?? []
}

// 핵심(지수 ETF) 전략의 달별 성과 — 한 달을 '월초에 사서 월말에 판' 거래 한 건으로 센다 (coreMonthly.js)
// 스냅샷은 운용 시작 뒤 첫 장과 달마다 마지막 장만 가져온다
async function fetchCoreMonthlyRows(since, trades) {
  if (!since) return {}
  const now = new Date().toISOString()
  const months = monthsBetween(since, now)
  const one = q => q.select('snapshotted_at, positions').limit(1).then(({ data, error }) => {
    if (error) throw error
    return data?.[0] ?? null
  })
  const [startSnap, ...endSnaps] = await Promise.all([
    one(supabase.from('portfolio_snapshots').gte('snapshotted_at', since).order('snapshotted_at', { ascending: true })),
    ...months.map(m => one(supabase.from('portfolio_snapshots')
      .gte('snapshotted_at', since).lt('snapshotted_at', monthStartIso(nextMonth(m)))
      .order('snapshotted_at', { ascending: false }))),
  ])
  const rows = {}
  CORE_STRATEGY_IDS.forEach(sid => {
    rows[sid] = monthlyRow(sid, monthlyResults(months, startSnap, endSnaps, trades, sid, kstMonth(now)))
  })
  return rows
}

// 과거 거래가 있었으나 strategies 테이블에 없는 완전 레거시 ID
// rsi_reversal·ma_cross 는 DB에 있으므로 fetchStrategyStats 가 자동 포함
const LEGACY_STRATEGY_IDS = []

export async function fetchStrategyStats() {
  const since = await fetchLiveSince()
  // strategies 테이블의 모든 type='strategy' 항목 (활성+비활성) — 과거 거래 포함
  const { data: stratRows } = await supabase
    .from('strategies')
    .select('id, is_active')
    .eq('type', 'strategy')
    .order('priority', { ascending: true })
  const inactive = new Set((stratRows ?? []).filter(s => s.is_active === false).map(s => s.id))

  const stratIds = stratRows?.length
    ? stratRows.map(s => s.id)
    : ['pullback', 'consolidation', 'rsi_bb_combo', 'breakout_52w', 'ma_cross',
       'ma_cross_pending', 'breakout_pending', 'volume_surge_pending']

  // bb_reversal·rsi_reversal은 DB에 없는 v1 레거시 → 별도 추가
  const allIds = [...stratIds, ...LEGACY_STRATEGY_IDS]

  const { data, error } = await sinceFilter(
    supabase.from('trades').select('traded_at, strategy, action, amount, pnl, pnl_pct'), 'traded_at', since)
  if (error) throw error
  // 달별 성과를 못 가져와도 나머지 표는 보여 준다 (핵심 줄은 청산 기준으로 남는다)
  const coreRows = await fetchCoreMonthlyRows(since, data).catch(() => ({}))

  const map = {}
  allIds.forEach(s => { map[s] = { trades: 0, wins: 0, pnlSum: 0, pnlPctSum: 0 } })

  data.forEach(t => {
    const action = t.action?.toLowerCase()
    if (action !== 'sell' && action !== 'stop') return
    // strategy가 "[\"ma_cross\"]" 형태의 JSON 배열 문자열로 저장된 경우 파싱
    let strategies = []
    if (Array.isArray(t.strategy)) {
      strategies = t.strategy
    } else if (typeof t.strategy === 'string') {
      try { strategies = JSON.parse(t.strategy) } catch { strategies = [t.strategy] }
    }
    strategies.forEach(s => {
      const key = s?.toLowerCase()
      if (!map[key]) return
      map[key].trades++
      if ((t.pnl ?? 0) > 0) map[key].wins++
      map[key].pnlSum += t.pnl ?? 0
      map[key].pnlPctSum += t.pnl_pct ?? 0
    })
  })

  // 운용 기록 시작 뒤에는 지금 쓰지 않고 거래도 없는 전략(예전 전략)을 표에서 뺀다
  const shown = since ? allIds.filter(s => !inactive.has(s) || map[s].trades > 0) : allIds

  return shown.map(s => {
    if (coreRows[s]) return coreRows[s]
    const m = map[s]
    const hasTrades = m.trades > 0
    return {
      strategy:  s,
      trades:    hasTrades ? m.trades : null,
      wins:      hasTrades ? m.wins : null,
      losses:    hasTrades ? m.trades - m.wins : null,
      winRate:   hasTrades ? Math.round((m.wins / m.trades) * 100) : null,
      avgPnlPct: hasTrades ? +(m.pnlPctSum / m.trades).toFixed(2) : null,
      totalPnl:  hasTrades ? Math.round(m.pnlSum) : null,
    }
  })
}

// config.py STRATEGY_CHANGELOG 와 동기화
const VERSION_FALLBACK = [
  { version: 'v2', name: '눌림목·조정구간 혼합전략',         since: '2026-05-27' },
  { version: 'v3', name: '임박 신호 전략',   since: '2026-05-28' },
  { version: 'v4', name: '골든크로스 임박 ADX 25', since: '2026-11-23' },
  { version: 'v5', name: 'ETF 핵심 50 + 개별 종목 50', since: '2026-12-03' },
]

export async function fetchVersionPerformance() {
  const since = await fetchLiveSince()
  // 버전 메타데이터 — 테이블 없으면 폴백
  // 테이블 스키마는 id/activated_at 컬럼이라 프론트 필드(version/since)로 정규화
  let versions = VERSION_FALLBACK
  const { data: vData, error: vErr } = await supabase
    .from('strategy_versions')
    .select('*')
    .order('id', { ascending: true })
  if (!vErr && vData?.length) {
    versions = vData.map(v => ({
      version:     v.version ?? v.id,
      name:        v.name,
      since:       v.since ?? v.activated_at?.slice(0, 10),
      description: v.description,
    }))
  }

  // 전략 id → version 맵 (strategies 테이블 기준)
  const { data: stratMeta } = await supabase
    .from('strategies')
    .select('id, version')
  const stratVersionMap = {}
  ;(stratMeta ?? []).forEach(s => { stratVersionMap[s.id] = s.version ?? 'v1' })

  // 거래 데이터 (strategy 필드는 버전 기록이 없는 거래의 대체 조회용)
  const { data: trades, error: tErr } = await sinceFilter(
    supabase.from('trades').select('strategy, strategy_version, action, pnl, pnl_pct'), 'traded_at', since)
  if (tErr) throw tErr

  // 거래 시점의 버전(매수할 때 기록된 strategy_version)으로 분류 — 전략 규칙을 바꾸고 버전을 올리면
  // 바꾸기 전 거래는 이전 버전에 남는다. 버전 기록이 없는 거래만 전략의 현재 버전으로 대신한다.
  function resolveVersion(t) {
    if (t.strategy_version) return t.strategy_version
    let sid = null
    if (Array.isArray(t.strategy))         sid = t.strategy[0]
    else if (typeof t.strategy === 'string') {
      try { sid = JSON.parse(t.strategy)[0] } catch { sid = t.strategy }
    }
    return (sid && stratVersionMap[sid]) || 'v1'
  }

  // 버전별 집계
  const map = {}
  trades.forEach(t => {
    const v = resolveVersion(t)
    if (!map[v]) map[v] = { buys: 0, closed: 0, wins: 0, pnlSum: 0, winPnl: 0, lossPnl: 0, pnlPctSum: 0 }
    if (t.action === 'buy') map[v].buys++
    if ((t.action === 'sell' || t.action === 'stop') && t.pnl != null) {
      const pnl = Number(t.pnl) || 0
      map[v].closed++
      if (pnl > 0) { map[v].wins++; map[v].winPnl += pnl }
      else          { map[v].lossPnl += pnl }
      map[v].pnlSum    += pnl
      map[v].pnlPctSum += Number(t.pnl_pct) || 0
    }
  })

  // 운용 기록 시작 뒤에는 그 뒤로 거래가 있는 버전과 현재(마지막) 버전만 — 예전 버전의 빈 칸을 늘어놓지 않는다
  const shown = since
    ? versions.filter((v, i) => i === versions.length - 1 || (map[v.version] && (map[v.version].buys || map[v.version].closed)))
    : versions

  return shown.map(v => {
    const m = map[v.version] ?? { buys: 0, closed: 0, wins: 0, pnlSum: 0, winPnl: 0, lossPnl: 0, pnlPctSum: 0 }
    return {
      version:     v.version,
      name:        v.name,
      since:       v.since,
      description: v.description,
      buy_count:   m.buys,
      sell_count:  m.closed,
      win_rate:    m.closed > 0 ? Math.round(m.wins / m.closed * 1000) / 10 : null,
      total_pnl:   Math.round(m.pnlSum),
      win_pnl:     Math.round(m.winPnl),
      loss_pnl:    Math.round(m.lossPnl),
      avg_pnl_pct: m.closed > 0 ? Math.round(m.pnlPctSum / m.closed * 100) / 100 : null,
    }
  })
}

// 운용 기록 시작 전에 만든 리포트(가상 매매 시절 집계)는 보여 주지 않는다 — generated_at 기준
async function fetchLatestGenerated(table) {
  const since = await fetchLiveSince().catch(() => undefined)
  if (since === undefined) return null
  const { data, error } = await sinceFilter(supabase.from(table).select('*'), 'generated_at', since)
    .order('week_start', { ascending: false })
    .limit(1)
  if (error) return null
  return data?.[0] ?? null
}

export async function fetchLatestWeeklyReport() {
  return fetchLatestGenerated('weekly_reports')
}

export async function fetchLatestStrategyEvaluation() {
  return fetchLatestGenerated('strategy_evaluations')
}

export async function fetchConfig() {
  const { data, error } = await supabase
    .from('config')
    .select('data')
    .eq('id', 1)
    .single()
  if (error) throw error
  return data.data
}

// 장 마감 감시 리포트 — 시장별 최신 1건
export async function fetchAiMonitors() {
  const since = await fetchLiveSince()
  const out = {}
  for (const kind of ['monitor_kr', 'monitor_us']) {
    const { data, error } = await sinceFilter(
      supabase.from('ai_reports').select('kind, created_at, status, data').eq('kind', kind), 'created_at', since)
      .order('created_at', { ascending: false })
      .limit(1)
    if (error) throw error
    if (data?.[0]) out[kind] = data[0]
  }
  return out
}
