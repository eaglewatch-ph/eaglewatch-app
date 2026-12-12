// The Scheduled − Authorized man-hours Δ cell, shared by both dashboards. Past dates never colour: today's windows vs a
// past ledger is not a discrepancy.
export function deltaText(delta: number): string {
  const r = Math.round(delta)
  return r === 0 ? '0' : `${r > 0 ? '+' : ''}${r.toLocaleString('en-PH')}`
}

export function deltaTone(delta: number, isToday: boolean): string {
  return isToday && Math.round(delta) !== 0 ? 'text-red-600' : 'text-gray-500'
}
