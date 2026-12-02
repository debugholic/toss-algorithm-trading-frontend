// 전략 표시명 — 백엔드 strategy.py 의 name(= strategies 테이블)과 같게. 화면마다 따로 두지 말고 여기서만 관리
export const STRATEGY_NAMES = {
  pullback:             '눌림목',
  consolidation:        '조정구간',
  rsi_bb_combo:         'RSI+BB 투매 반등',
  ma_pullback:          '골든크로스 눌림목',
  buyback:              '자사주 매입 공시',
  buyback_dip:          '자사주 매입 · 하락 뒤',
  trend_core:           '지수 추세 추종',
  global_core:          '미국 지수 보유',
  ma_cross_pending:     '골든크로스 임박',
  breakout_pending:     '52주 고가 임박',
  volume_surge_pending: '거래량 증가 임박',
  // 퇴출된 예전 전략 — 과거 거래 표시용
  ma_cross:             'MA 크로스',
  breakout_52w:         '52주 신고가',
  rsi_reversal:         'RSI 역발산',
  bb_reversal:          'BB 반등',
}

// 핵심(지수 ETF) 전략 — 개별 종목 10슬롯에 들어가지 않는다 (백엔드 strategy.CORE_IDS)
export const CORE_STRATEGY_IDS = ['trend_core', 'global_core']

// 청산 규칙 요약 — 백엔드 strategy.py 의 max_hold_days · stop_loss_pct 와 같게
export const STRATEGY_EXIT = {
  buyback_dip:  { hold: 10, stop: -7 },
  buyback:      { hold: 5,  stop: -7 },
  rsi_bb_combo: { hold: 5,  stop: -5 },
  ma_pullback:  { hold: 20, stop: -7 },
  trend_core:   { note: '월말 종가가 6개월 평균 아래면 전량 매도' },
  global_core:  { note: '계속 보유 · 달마다 비중 맞춤' },
}

// 매도 사유 — 백엔드가 trades.exit_reason 에 남기는 값
export const EXIT_REASONS = {
  stop_loss:  '손절',
  time:       '보유 기간',
  preempt:    '자리 양보',
  rebalance:  '비중 맞춤',
  strategy:   '전략 매도',
  protective: '보호 청산',
}

// strategy 필드는 배열 · JSON 문자열('["buyback"]') · 단일 문자열로 섞여 온다 → 항상 id 배열로
export function strategyIds(v) {
  if (!v) return []
  if (Array.isArray(v)) return v
  if (typeof v === 'string') {
    try {
      const parsed = JSON.parse(v)
      return Array.isArray(parsed) ? parsed : [parsed]
    } catch {
      return [v]
    }
  }
  return [v]
}

export function fmtStrategy(v) {
  const ids = strategyIds(v)
  return ids.length ? ids.map(x => STRATEGY_NAMES[x] || x).join('+') : '-'
}

export function isCoreStrategy(v) {
  return strategyIds(v).some(x => CORE_STRATEGY_IDS.includes(x))
}

// 보유 종목의 청산 규칙 한 줄 — 규칙이 정리되지 않은 예전 전략은 null
export function exitRuleText(v) {
  const rule = STRATEGY_EXIT[strategyIds(v)[0]]
  if (!rule) return null
  return rule.note ?? `${rule.hold}거래일째 장 마감 무렵 매도 · 손절 ${rule.stop}%`
}
