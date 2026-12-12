// lib/movements/deployment-drilldown.ts
//
// Pure, client-safe helpers for the deployment drill-down panel: given the
// raw deployed-AO rows for a window, filter/group them for whichever count
// the user clicked. Classification delegates to deriveDeploymentCategory —
// the SAME function the report aggregates use — so panel counts can never
// disagree with the tiles. Parity is locked by
// __tests__/lib/movements/deployment-drilldown.test.ts.

import {
  deriveDeploymentCategory,
  deploymentOriginLabel,
  DEPLOYMENT_CATEGORY_LABEL,
  DEPLOYMENT_SUBGROUP_LABEL,
  type DeploymentCategory,
  type DeploymentSubGroup,
  type DeploymentCountRow,
} from '@/lib/movements/deployment-category'
import { eachDayPHT } from '@/lib/datetime/pht'

// Flattened, serializable deployed-AO row (built server-side by
// lib/movements/deployment-rows.ts; safe across the RSC boundary).
export type DeploymentRow = {
  id: string
  guardId: string
  guardName: string | null
  guardCode: string | null
  priorStatus: string | null
  priorDetachmentId: string | null
  priorDetachmentName: string | null
  detachmentId: string | null
  detachmentName: string | null
  /** YYYY-MM-DD (DB date column — no timezone component). */
  effectiveDate: string
}

export type DrilldownSelection =
  | { kind: 'all' }
  | { kind: 'distinct' }
  | { kind: 'category'; category: DeploymentCategory; subGroup?: Exclude<DeploymentSubGroup, null> }
  | { kind: 'origin'; priorStatus: string | null; detachmentChanged: boolean }
  | { kind: 'day'; date: string }

function classify(r: DeploymentRow) {
  return deriveDeploymentCategory({
    priorStatus: r.priorStatus,
    priorDetachmentId: r.priorDetachmentId,
    detachmentId: r.detachmentId,
  })
}

export function filterRowsForSelection(rows: DeploymentRow[], sel: DrilldownSelection): DeploymentRow[] {
  switch (sel.kind) {
    case 'all':
    case 'distinct':
      return rows
    case 'category':
      return rows.filter((r) => {
        const c = classify(r)
        if (c.category !== sel.category) return false
        return sel.subGroup ? c.subGroup === sel.subGroup : true
      })
    case 'origin':
      return rows.filter((r) =>
        r.priorStatus === sel.priorStatus &&
        (r.priorDetachmentId !== r.detachmentId) === sel.detachmentChanged)
    case 'day':
      return rows.filter((r) => r.effectiveDate === sel.date)
  }
}

export type DistinctGuardRow = {
  guardId: string
  guardName: string | null
  guardCode: string | null
  deployments: number
  latest: DeploymentRow
}

// One entry per guard; rows arrive effective_date-desc from the loader but
// grouping re-checks so the helper doesn't depend on input order.
export function groupDistinctGuards(rows: DeploymentRow[]): DistinctGuardRow[] {
  const byGuard = new Map<string, DistinctGuardRow>()
  for (const r of rows) {
    const g = byGuard.get(r.guardId)
    if (!g) {
      byGuard.set(r.guardId, { guardId: r.guardId, guardName: r.guardName, guardCode: r.guardCode, deployments: 1, latest: r })
    } else {
      g.deployments += 1
      if (r.effectiveDate > g.latest.effectiveDate) g.latest = r
    }
  }
  return [...byGuard.values()].sort((a, b) =>
    b.latest.effectiveDate.localeCompare(a.latest.effectiveDate) ||
    (a.guardName ?? '').localeCompare(b.guardName ?? ''))
}

// Rebuild the DeploymentCountRow[] shape the daily_deployment_counts RPC
// returned, from raw rows — so the page keeps using aggregateDeploymentStats
// unchanged, now fed from the single row fetch.
export function countRowsFromDeploymentRows(rows: DeploymentRow[]): DeploymentCountRow[] {
  const groups = new Map<string, { prior_status: string | null; detachment_changed: boolean; guards: Set<string>; total: number }>()
  for (const r of rows) {
    const changed = r.priorDetachmentId !== r.detachmentId
    const key = `${r.priorStatus ?? ' '}|${changed}`
    let g = groups.get(key)
    if (!g) {
      g = { prior_status: r.priorStatus, detachment_changed: changed, guards: new Set(), total: 0 }
      groups.set(key, g)
    }
    g.guards.add(r.guardId)
    g.total += 1
  }
  return [...groups.values()].map((g) => ({
    prior_status: g.prior_status,
    detachment_changed: g.detachment_changed,
    distinct_guards: g.guards.size,
    total: g.total,
  }))
}

// Per-day totals with zero-fill, inclusive of both endpoints. Date math is
// noon-anchored so the day sequence is stable in any runtime zone (CLAUDE.md
// invariant #5).
export function dailyDeploymentSeries(rows: DeploymentRow[], from: string, to: string): Array<{ date: string; total: number }> {
  const byDay = new Map<string, number>()
  for (const r of rows) byDay.set(r.effectiveDate, (byDay.get(r.effectiveDate) ?? 0) + 1)
  return eachDayPHT(from, to).map((date) => ({ date, total: byDay.get(date) ?? 0 }))
}

export function selectionLabel(sel: DrilldownSelection): string {
  switch (sel.kind) {
    case 'all':      return 'All deployments'
    case 'distinct': return 'Distinct guards'
    case 'category':
      return DEPLOYMENT_CATEGORY_LABEL[sel.category]
        + (sel.subGroup ? ` · ${DEPLOYMENT_SUBGROUP_LABEL[sel.subGroup]}` : '')
    case 'origin': {
      const { category, subGroup } = deriveDeploymentCategory({
        priorStatus: sel.priorStatus,
        // Reconstruct "changed" with synthetic ids — only the boolean matters.
        priorDetachmentId: sel.detachmentChanged ? 'a' : 'same',
        detachmentId: sel.detachmentChanged ? 'b' : 'same',
      })
      return DEPLOYMENT_CATEGORY_LABEL[category]
        + (subGroup ? ` · ${DEPLOYMENT_SUBGROUP_LABEL[subGroup]}` : '')
        + ` — ${deploymentOriginLabel(sel.priorStatus)}`
    }
    case 'day': return `Deployments on ${sel.date}`
  }
}
