import { addDaysPHT } from '@/lib/datetime/pht'
import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline-predicate'
import { phtDateOf } from './case-status'
import type { DeviationCaseRow, RbtdCaseRow, MonthlyCaseRow, TopListEntry, DisciplineKpis } from './types'

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** N ascending YYYY-MM keys ending at the anchor's month (inclusive). */
export function monthKeysInWindow(anchor: string, months: number): string[] {
  const [y, m] = anchor.slice(0, 7).split('-').map(Number)
  const keys: string[] = []
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1))
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
  }
  return keys
}

function monthLabel(key: string): string {
  const [y, m] = key.split('-').map(Number)
  return `${MONTH_LABELS[m - 1]} ${String(y).slice(2)}`
}

export function buildMonthlySeries(input: {
  today: string
  months: number
  deviationDates: string[]
  rbtdDates: string[]
}): MonthlyCaseRow[] {
  const keys = monthKeysInWindow(input.today, input.months)
  const dev = new Map<string, number>()
  const rbtd = new Map<string, number>()
  for (const d of input.deviationDates) {
    const k = phtDateOf(d).slice(0, 7)
    dev.set(k, (dev.get(k) ?? 0) + 1)
  }
  for (const d of input.rbtdDates) {
    const k = phtDateOf(d).slice(0, 7)
    rbtd.set(k, (rbtd.get(k) ?? 0) + 1)
  }
  return keys.map((k) => ({
    month: k,
    monthLabel: monthLabel(k),
    deviation: dev.get(k) ?? 0,
    rbtd: rbtd.get(k) ?? 0,
  }))
}

export function aggregateTopList(
  items: Array<{ id: string | null; name: string }>,
  limit: number,
): TopListEntry[] {
  const counts = new Map<string, { name: string; count: number }>()
  for (const it of items) {
    if (!it.id) continue
    const cur = counts.get(it.id)
    if (cur) cur.count += 1
    else counts.set(it.id, { name: it.name, count: 1 })
  }
  return [...counts.entries()]
    .map(([id, v]) => ({ id, name: v.name, count: v.count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit)
}

function inWindow(iso: string | null, cutoff: string): boolean {
  if (!iso) return false
  return phtDateOf(iso) >= cutoff
}

export function computeKpis(input: {
  today: string
  months: number
  /** All non-voided/voided IAS rows (any parent) for the all-time needs-action count. */
  allIasRows: DeviationCaseRow[]
  /** Deviation-tab rows in the current window (IAS parent NULL + flagged). */
  deviationCases: DeviationCaseRow[]
  rbtdCases: RbtdCaseRow[]
  /** PR1 = 0; PR2 = count of flagged deviations with no linked IAS. */
  awaitingIas: number
}): DisciplineKpis {
  const { today, months } = input
  const cutoff = addDaysPHT(today, -30 * months)
  const prevCutoff = addDaysPHT(today, -30 * months * 2)

  // Needs action (all-time): non-voided IAS with no action, plus awaiting-IAS bucket (PR2).
  const openIas = input.allIasRows.filter((r) => !r.voidedAt && !(r.actionTaken?.trim()))
  const needsActionStalled = openIas.filter((r) => isStalled(r.filedAt, r.actionTaken, today)).length
  const needsAction = openIas.length + input.awaitingIas

  // New cases (window).
  const devInWindow = input.deviationCases.filter((r) => inWindow(r.filedAt, cutoff))
  const rbtdInWindow = input.rbtdCases.filter((r) => inWindow(r.effectiveDate, cutoff))
  const newCasesDeviation = devInWindow.length
  const newCasesRbtd = rbtdInWindow.length
  const newCasesWindow = newCasesDeviation + newCasesRbtd

  // Previous window (the months immediately before the current window).
  const devPrev = input.deviationCases.filter((r) => inWindow(r.filedAt, prevCutoff) && !inWindow(r.filedAt, cutoff)).length
  const rbtdPrev = input.rbtdCases.filter((r) => inWindow(r.effectiveDate, prevCutoff) && !inWindow(r.effectiveDate, cutoff)).length
  const prevWindow = devPrev + rbtdPrev
  const deltaCount = newCasesWindow - prevWindow
  const deltaPct = prevWindow > 0 ? Math.round((deltaCount / prevWindow) * 100) : 0

  // Actioned (window): IAS cases filed in window that now carry an action.
  const actionedWindow = devInWindow.filter((r) => r.kind === 'ias' && !r.voidedAt && !!(r.actionTaken?.trim())).length
  const actionedPct = devInWindow.length > 0 ? Math.round((actionedWindow / devInWindow.length) * 100) : 0

  // Sparkline: monthly new-case totals across the window.
  const series = buildMonthlySeries({
    today, months,
    deviationDates: input.deviationCases.map((r) => r.filedAt).filter((d): d is string => !!d),
    rbtdDates: input.rbtdCases.map((r) => r.effectiveDate),
  })
  const newCasesSparkline = series.map((s) => s.deviation + s.rbtd)

  return {
    needsAction,
    needsActionStalled,
    needsActionAwaitingIas: input.awaitingIas,
    newCasesWindow,
    newCasesDeviation,
    newCasesRbtd,
    newCasesSparkline,
    actionedWindow,
    actionedPct,
    prevWindow,
    deltaCount,
    deltaPct,
  }
}
