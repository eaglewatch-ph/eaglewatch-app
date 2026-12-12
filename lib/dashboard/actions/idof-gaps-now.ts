// lib/dashboard/actions/idof-gaps-now.ts
'use server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { CardData } from '@/lib/dashboard/types'
import { getRequestPooledCoverageAll } from '@/lib/detachments/pooled-coverage-request'
import { regularGuardGapRows } from '@/lib/dashboard/regular-guard-gaps'

// "IDOF gaps right now" — POOLS (a main detachment + its live sub-detachments, or one unlinked detachment)
// whose actual on-duty headcount today is below their effective authorized total (permanent + temporary).
//
// Required AND on-duty are both read LIVE from ONE membership read (getRequestPooledCoverageAll → loadPooledCoverageAll → getCoverageForDetachments, shared by both cards within one render):
// the effective count (permanent + temporary, jointly clamped per shift, summed over the pool — owner decision
// 2026-09-24) and the D3 on-duty headcount, so the two can never disagree after a link / unlink between
// snapshot runs. Same figures as the coverage-health snapshot and the map pins. One row per pool, keyed to the
// main; a sub never has its own row.
// Gap = required - on_duty, floored at 0.
// Only pools with a positive gap are surfaced; the hero counts those.
// DS/NS split is intentionally omitted. Items show the aggregate gap instead ("3 short").
export async function getIdofGapsNowData(): Promise<CardData> {
  await requireAdmin()
  const today = getRequestTodayPHT()

  const pools = await getRequestPooledCoverageAll(today)
  const gaps = regularGuardGapRows(pools)

  const total = gaps.length
  const severity: CardData['severity'] =
    total >= 5 ? 'danger' :
    total >= 3 ? 'warn'   : 'ok'

  return {
    heroNum: total,
    severity,
    items: gaps.slice(0, 3).map(g => ({
      id: g.id,
      name: g.name,
      subText: `Required ${g.required}`,
      rightLabel: `-${g.gap}`,
      rightSeverity: (g.gap >= 10 ? 'danger' : g.gap >= 5 ? 'warn' : 'ok') as CardData['severity'],
      href: `/dashboard/admin/deployment/demand`,
    })),
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/admin/deployment/demand',
    emptyMessage: pools.size === 0
      ? 'No active detachments.'
      : 'No detachments under authorized headcount.',
  }
}
