// lib/dashboard/actions/lacking-regular-guards.ts
'use server'
import { requireAdmin } from '@/lib/auth'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { CardData } from '@/lib/dashboard/types'
import { getRequestPooledCoverageAll } from '@/lib/detachments/pooled-coverage-request'
import { regularGuardGapRows } from '@/lib/dashboard/regular-guard-gaps'

// "Lacking Regular Guards" — per-POOL gap between required regular guards and on-duty headcount (a pool is a
// main detachment + its live sub-detachments, or one unlinked detachment), totalled across all active pools
// and listed top-10 in a wide card.
//
// Required is the EFFECTIVE count (permanent + temporary, jointly clamped per shift, summed over the pool) and
// on-duty is the D3 headcount, both read live from ONE membership read (getRequestPooledCoverageAll → loadPooledCoverageAll → getCoverageForDetachments, shared by both cards within one render),
// NOT from the snapshot's regular_* columns (they drop the NS half of dual-shift lines and ignore augmentation /
// temporary reductions — owner decision 2026-09-24) nor its on-duty (stamped membership can lag an unlink).
// Same figures as "IDOF gaps right now". One row per pool, keyed to the main. The hero number is the SUM of
// positive gaps across all active pools (not just the top 10).
//
// Gap = required - on_duty, floored at 0.
export async function getLackingRegularGuardsData(): Promise<CardData> {
  await requireAdmin()
  const today = getRequestTodayPHT()

  const pools = await getRequestPooledCoverageAll(today)
  const gaps = regularGuardGapRows(pools)

  // Hero = SUM of all gaps (not just top 10), per plan.
  const totalGap = gaps.reduce((acc, g) => acc + g.gap, 0)
  const severity: CardData['severity'] =
    totalGap >= 20 ? 'danger' :
    totalGap >= 5  ? 'warn'   : 'ok'

  return {
    heroNum: totalGap,
    severity,
    items: gaps.slice(0, 10).map(g => ({
      id: g.id,
      name: g.name,
      subText: g.clientName ?? '—',
      rightLabel: `-${g.gap}`,
      rightSeverity: (g.gap >= 10 ? 'danger' : g.gap >= 5 ? 'warn' : 'ok') as CardData['severity'],
      href: `/dashboard/admin/deployment/demand?view=regulars`,
    })),
    asOfMs: Date.now(),
    viewAllHref: '/dashboard/admin/deployment/demand?view=regulars',
    emptyMessage: pools.size === 0
      ? 'No active detachments.'
      : 'No detachments are short on regular guards.',
  }
}
