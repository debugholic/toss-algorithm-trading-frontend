// 핵심(지수 ETF) 전략의 달별 성과 — 계속 들고 있어 매도(청산)가 거의 없으므로, 청산 건으로 세는 승률이 나오지 않는다.
// 그래서 달마다 '월초에 새로 사서 월말에 판 것'으로 보고 한 달을 거래 한 건으로 센다.
//   그달 손익 = 월말 평가액 − 월초 평가액 − 그달 매수액 + 그달 매도액(세금 뺀 금액)
//   그달 수익률 = 그달 손익 ÷ (월초 평가액 + 그달 매수액)
// 월초 평가액은 지난달 마지막 스냅샷 값(첫 달은 운용 시작 뒤 첫 스냅샷)이라 달별 손익을 더하면 시작 뒤 전체 손익과 같다.
// 분배금은 스냅샷 평가액·거래 기록에 잡히지 않아 빠진다.

// UTC ISO → KST 'YYYY-MM'
export function kstMonth(iso) {
  return new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 7)
}

// 'YYYY-MM' 의 KST 1일 0시 → UTC ISO
export function monthStartIso(month) {
  return new Date(`${month}-01T00:00:00+09:00`).toISOString()
}

export function nextMonth(month) {
  const [y, m] = month.split('-').map(Number)
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
}

// since(UTC ISO) 가 든 달부터 now 가 든 달까지 'YYYY-MM' 목록
export function monthsBetween(since, now) {
  const out = []
  const last = kstMonth(now)
  for (let m = kstMonth(since); m <= last; m = nextMonth(m)) out.push(m)
  return out
}

function idsOf(v) {
  if (!v) return []
  if (Array.isArray(v)) return v
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : [p] } catch { return [v] }
  }
  return [v]
}

// 스냅샷 positions 중 그 전략 종목의 평가액 합계
export function coreEval(snapshot, sid) {
  if (!snapshot) return 0
  return (snapshot.positions ?? [])
    .filter(p => idsOf(p.strategy).includes(sid))
    .reduce((sum, p) => sum + (Number(p.eval_amount) || 0), 0)
}

/**
 * 달별 성과 계산 (네트워크 없음 — 테스트용으로 분리)
 * @param {string[]} months       'YYYY-MM' 오름차순
 * @param {object}   startSnap    운용 시작 뒤 첫 스냅샷 {positions}
 * @param {object[]} endSnaps     months 와 같은 순서 — 그달 마지막 스냅샷 (없으면 null)
 * @param {object[]} trades       [{traded_at, action, amount, strategy}]
 * @param {string}   sid          전략 id
 * @param {string}   currentMonth 아직 끝나지 않은 달 'YYYY-MM'
 * @returns {{month, pnl, pct, done}[]} 들고 있지도 거래하지도 않은 달은 빠진다
 */
export function monthlyResults(months, startSnap, endSnaps, trades, sid, currentMonth) {
  const out = []
  let open = coreEval(startSnap, sid)
  months.forEach((month, i) => {
    const mine = trades.filter(t => kstMonth(t.traded_at) === month && idsOf(t.strategy).includes(sid))
    const buys = mine.filter(t => t.action === 'buy').reduce((s, t) => s + (Number(t.amount) || 0), 0)
    const sells = mine.filter(t => t.action === 'sell' || t.action === 'stop').reduce((s, t) => s + (Number(t.amount) || 0), 0)
    const close = endSnaps[i] ? coreEval(endSnaps[i], sid) : open
    const base = open + buys
    if (base > 0) {
      const pnl = close - open - buys + sells
      out.push({ month, pnl: Math.round(pnl), pct: Math.round(pnl / base * 10000) / 100, done: month < currentMonth })
    }
    open = close
  })
  return out
}

/**
 * 전략별 성과 표의 한 줄 — 끝난 달만 승률·평균에 넣고, 총손익은 진행 중인 달까지 더한다.
 * 끝난 달이 없으면 trades 는 null 이고 current 에 이번 달 성과를 담는다.
 */
export function monthlyRow(sid, results) {
  const done = results.filter(r => r.done)
  const current = results.find(r => !r.done) ?? null
  const wins = done.filter(r => r.pnl > 0).length
  return {
    strategy:  sid,
    unit:      'month',
    trades:    done.length || null,
    wins:      done.length ? wins : null,
    losses:    done.length ? done.length - wins : null,
    winRate:   done.length ? Math.round(wins / done.length * 100) : null,
    avgPnlPct: done.length ? Math.round(done.reduce((s, r) => s + r.pct, 0) / done.length * 100) / 100 : null,
    totalPnl:  results.length ? results.reduce((s, r) => s + r.pnl, 0) : null,
    current,
    months:    results,
  }
}
