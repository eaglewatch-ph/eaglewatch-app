// lib/movements/deployment-category.ts
//
// Pure derivation of a DEPLOYED Assignment Order's category from the snapshot
// captured at deploy time (prior_status + the prior→new detachment change).
// Server- AND client-safe: imports only the plain status-set constant from
// lib/employee-statuses.ts; no server-only deps. See Spec A §5.3.

import { EMPLOYEE_OUT_STATUSES } from '@/lib/employee-statuses'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'

export type DeploymentCategory = 'back_to_duty' | 'fresh' | 'transferred' | 'other'
export type DeploymentSubGroup = 'leave' | 'disciplinary' | null

export type DeploymentClassification = {
  category: DeploymentCategory
  /** Only set for `back_to_duty`; null otherwise. */
  subGroup: DeploymentSubGroup
}

// The disciplinary subset of EMPLOYEE_OUT_STATUSES — everything else in that
// set is a leave. Kept as its own literal set (not derived) so the leave/
// discipline split is explicit and testable.
const DISCIPLINARY_OUT_STATUSES = new Set<string>([
  'awol_unverified', 'awol_confirmed', 'under_investigation', 'suspended',
])

// Not-previously-posted origins → a fresh deployment (spec §5.3).
const FRESH_STATUSES = new Set<string>([
  'new_guard', 'for_interview', 'for_ojt', 'reserve', 'floating',
])

const OUT_STATUSES = new Set<string>(EMPLOYEE_OUT_STATUSES)

// Core classifier — keyed on whether the detachment changed (a boolean), so it
// serves BOTH the row renderer (which has the prior/new ids) and the stats RPC
// (which returns a precomputed `detachment_changed`). Single source of truth.
export function classifyDeployment(args: {
  priorStatus: string | null
  detachmentChanged: boolean
}): DeploymentClassification {
  const { priorStatus, detachmentChanged } = args

  if (priorStatus && OUT_STATUSES.has(priorStatus)) {
    return {
      category: 'back_to_duty',
      subGroup: DISCIPLINARY_OUT_STATUSES.has(priorStatus) ? 'disciplinary' : 'leave',
    }
  }

  if (priorStatus && FRESH_STATUSES.has(priorStatus)) {
    return { category: 'fresh', subGroup: null }
  }

  // Was already on duty → it's a transfer iff the posting actually changed.
  // A null prior detachment (no posting captured) with a new detachment is
  // still a move onto a post → transferred (detachmentChanged === true).
  if (priorStatus === 'on_duty' && detachmentChanged) {
    return { category: 'transferred', subGroup: null }
  }

  // on_duty + same detachment (re-issued AO), or null / unrecognized prior_status
  // (legacy rows with no captured origin) → Other. Still appears in DEPLOYED.
  return { category: 'other', subGroup: null }
}

export function deriveDeploymentCategory(args: {
  priorStatus: string | null
  priorDetachmentId: string | null
  detachmentId: string | null
}): DeploymentClassification {
  return classifyDeployment({
    priorStatus: args.priorStatus,
    detachmentChanged: args.priorDetachmentId !== args.detachmentId,
  })
}

// Display labels for the category badge (Task 4). Kept here so the badge text
// and the derivation never drift.
export const DEPLOYMENT_CATEGORY_LABEL: Record<DeploymentCategory, string> = {
  back_to_duty: 'Back to Duty',
  fresh:        'Fresh Deployed',
  transferred:  'Transferred',
  other:        'Deployed',
}

export const DEPLOYMENT_SUBGROUP_LABEL: Record<Exclude<DeploymentSubGroup, null>, string> = {
  leave:        'Leave',
  disciplinary: 'Disciplinary',
}

// Humanize a prior_status origin key for the stats breakdown ("on_sick_leave"
// → "Sick Leave"). Reuses the movement dictionary; same fallback as the row
// pill's leaveLabel so the panel and the row never disagree.
export function deploymentOriginLabel(priorStatus: string | null): string {
  if (!priorStatus) return 'Unknown'
  return (MOVEMENT_LABEL as Record<string, string>)[priorStatus]
    ?? priorStatus.replace(/^on_/, '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

// ── Stats aggregation (Spec A §5.5) ───────────────────────────────────────
// Shape returned by the daily_deployment_counts RPC (raw per-origin groupings;
// category derived here, not in SQL).
export type DeploymentCountRow = {
  prior_status: string | null
  detachment_changed: boolean
  distinct_guards: number
  total: number
}

export type DeploymentStatItem = { key: string; label: string; distinct: number; total: number }
export type DeploymentSubgroupStat = { total: number; distinct: number; items: DeploymentStatItem[] }
export type DeploymentStats = {
  total: number
  /** Sum of per-origin distinct (NOT overall-distinct — for that use the
   *  deployment_distinct_guards RPC, which de-dupes a guard across origins). */
  distinctSum: number
  backToDuty: { total: number; distinct: number; leave: DeploymentSubgroupStat; disciplinary: DeploymentSubgroupStat }
  fresh: DeploymentSubgroupStat
  transferred: { total: number; distinct: number }
  other: { total: number; distinct: number }
}

export function aggregateDeploymentStats(rows: DeploymentCountRow[]): DeploymentStats {
  const empty = (): DeploymentSubgroupStat => ({ total: 0, distinct: 0, items: [] })
  const s: DeploymentStats = {
    total: 0, distinctSum: 0,
    backToDuty: { total: 0, distinct: 0, leave: empty(), disciplinary: empty() },
    fresh: empty(),
    transferred: { total: 0, distinct: 0 },
    other: { total: 0, distinct: 0 },
  }
  const push = (g: DeploymentSubgroupStat, r: DeploymentCountRow) => {
    g.total += r.total
    g.distinct += r.distinct_guards
    g.items.push({
      key: r.prior_status ?? '—',
      label: deploymentOriginLabel(r.prior_status),
      distinct: r.distinct_guards,
      total: r.total,
    })
  }
  for (const r of rows) {
    s.total += r.total
    s.distinctSum += r.distinct_guards
    const { category, subGroup } = classifyDeployment({
      priorStatus: r.prior_status, detachmentChanged: r.detachment_changed,
    })
    if (category === 'back_to_duty') {
      s.backToDuty.total += r.total
      s.backToDuty.distinct += r.distinct_guards
      push(subGroup === 'disciplinary' ? s.backToDuty.disciplinary : s.backToDuty.leave, r)
    } else if (category === 'fresh') {
      push(s.fresh, r)
    } else if (category === 'transferred') {
      s.transferred.total += r.total
      s.transferred.distinct += r.distinct_guards
    } else {
      s.other.total += r.total
      s.other.distinct += r.distinct_guards
    }
  }
  // Stable, largest-first item ordering for display.
  for (const g of [s.backToDuty.leave, s.backToDuty.disciplinary, s.fresh]) {
    g.items.sort((a, b) => b.total - a.total || a.label.localeCompare(b.label))
  }
  return s
}
