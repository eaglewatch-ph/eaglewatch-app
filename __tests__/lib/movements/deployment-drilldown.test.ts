import { describe, it, expect } from 'vitest'
import {
  filterRowsForSelection,
  groupDistinctGuards,
  countRowsFromDeploymentRows,
  dailyDeploymentSeries,
  selectionLabel,
  type DeploymentRow,
  type DrilldownSelection,
} from '@/lib/movements/deployment-drilldown'
import {
  aggregateDeploymentStats,
  deriveDeploymentCategory,
} from '@/lib/movements/deployment-category'

let seq = 0
function row(over: Partial<DeploymentRow>): DeploymentRow {
  seq += 1
  return {
    id: `mv-${seq}`,
    guardId: `g-${seq}`,
    guardName: `Guard ${seq}`,
    guardCode: `EW-${1000 + seq}`,
    priorStatus: 'new_guard',
    priorDetachmentId: null,
    priorDetachmentName: null,
    detachmentId: 'det-a',
    detachmentName: 'Det A',
    effectiveDate: '2026-07-10',
    ...over,
  }
}

// A corpus covering every category: fresh (new_guard, reserve), back_to_duty
// leave (on_sick_leave), back_to_duty disciplinary (suspended), transferred
// (on_duty + det change), other (on_duty same det, and null prior_status),
// plus one guard deployed twice (dup guardId) for distinct-mode grouping.
function corpus(): DeploymentRow[] {
  return [
    row({ priorStatus: 'new_guard' }),
    row({ priorStatus: 'reserve' }),
    row({ priorStatus: 'on_sick_leave', effectiveDate: '2026-07-11' }),
    row({ priorStatus: 'suspended' }),
    row({ priorStatus: 'on_duty', priorDetachmentId: 'det-b', detachmentId: 'det-a' }),
    row({ priorStatus: 'on_duty', priorDetachmentId: 'det-a', detachmentId: 'det-a' }),
    row({ priorStatus: null, effectiveDate: '2026-07-12' }),
    // same guard twice (fresh then transferred)
    row({ guardId: 'g-dup', priorStatus: 'reserve', effectiveDate: '2026-07-01' }),
    row({ guardId: 'g-dup', priorStatus: 'on_duty', priorDetachmentId: 'det-a', detachmentId: 'det-b', effectiveDate: '2026-07-15' }),
  ]
}

describe('countRowsFromDeploymentRows → aggregateDeploymentStats parity', () => {
  it('grouped count-rows reproduce the same stats the RPC path produced', () => {
    const rows = corpus()
    const stats = aggregateDeploymentStats(countRowsFromDeploymentRows(rows))
    expect(stats.total).toBe(rows.length)
    expect(stats.fresh.total).toBe(3)          // new_guard, reserve, reserve(dup)
    expect(stats.backToDuty.total).toBe(2)     // sick leave + suspended
    expect(stats.backToDuty.leave.total).toBe(1)
    expect(stats.backToDuty.disciplinary.total).toBe(1)
    expect(stats.transferred.total).toBe(2)    // on_duty det change ×2
    expect(stats.other.total).toBe(2)          // same-det AO + null prior
  })

  it('distinct_guards per group counts unique guards, not rows', () => {
    const rows = [
      row({ guardId: 'g-x', priorStatus: 'reserve' }),
      row({ guardId: 'g-x', priorStatus: 'reserve' }),
    ]
    const counts = countRowsFromDeploymentRows(rows)
    expect(counts).toHaveLength(1)
    expect(counts[0]).toMatchObject({ prior_status: 'reserve', total: 2, distinct_guards: 1 })
  })
})

describe('filterRowsForSelection', () => {
  const rows = corpus()

  it('kind=all returns everything', () => {
    expect(filterRowsForSelection(rows, { kind: 'all' })).toHaveLength(rows.length)
  })

  it('every category selection matches the classifier row-by-row', () => {
    for (const category of ['back_to_duty', 'fresh', 'transferred', 'other'] as const) {
      const got = filterRowsForSelection(rows, { kind: 'category', category })
      const want = rows.filter((r) =>
        deriveDeploymentCategory({
          priorStatus: r.priorStatus,
          priorDetachmentId: r.priorDetachmentId,
          detachmentId: r.detachmentId,
        }).category === category)
      expect(got.map((r) => r.id).sort()).toEqual(want.map((r) => r.id).sort())
    }
  })

  it('subGroup narrows back_to_duty to leave / disciplinary', () => {
    const leave = filterRowsForSelection(rows, { kind: 'category', category: 'back_to_duty', subGroup: 'leave' })
    expect(leave.map((r) => r.priorStatus)).toEqual(['on_sick_leave'])
    const disc = filterRowsForSelection(rows, { kind: 'category', category: 'back_to_duty', subGroup: 'disciplinary' })
    expect(disc.map((r) => r.priorStatus)).toEqual(['suspended'])
  })

  it('kind=origin matches one prior_status + detachmentChanged combo (null-safe)', () => {
    const nullOrigin = filterRowsForSelection(rows, { kind: 'origin', priorStatus: null, detachmentChanged: true })
    expect(nullOrigin).toHaveLength(1)
    expect(nullOrigin[0].priorStatus).toBeNull()
    const sameDet = filterRowsForSelection(rows, { kind: 'origin', priorStatus: 'on_duty', detachmentChanged: false })
    expect(sameDet).toHaveLength(1)
  })

  it('kind=day filters by effectiveDate', () => {
    expect(filterRowsForSelection(rows, { kind: 'day', date: '2026-07-11' })).toHaveLength(1)
  })

  it('parity: per-category selection sizes equal aggregated stats totals', () => {
    const stats = aggregateDeploymentStats(countRowsFromDeploymentRows(rows))
    expect(filterRowsForSelection(rows, { kind: 'category', category: 'fresh' })).toHaveLength(stats.fresh.total)
    expect(filterRowsForSelection(rows, { kind: 'category', category: 'back_to_duty' })).toHaveLength(stats.backToDuty.total)
    expect(filterRowsForSelection(rows, { kind: 'category', category: 'transferred' })).toHaveLength(stats.transferred.total)
    expect(filterRowsForSelection(rows, { kind: 'category', category: 'other' })).toHaveLength(stats.other.total)
  })
})

describe('groupDistinctGuards', () => {
  it('one entry per guard, newest deployment surfaced, count badge data', () => {
    const rows = corpus()
    const grouped = groupDistinctGuards(rows)
    expect(grouped).toHaveLength(new Set(rows.map((r) => r.guardId)).size)
    const dup = grouped.find((g) => g.guardId === 'g-dup')!
    expect(dup.deployments).toBe(2)
    expect(dup.latest.effectiveDate).toBe('2026-07-15')
  })
})

describe('dailyDeploymentSeries', () => {
  it('fills missing days with zero across the window (inclusive)', () => {
    const rows = [
      row({ effectiveDate: '2026-07-01' }),
      row({ effectiveDate: '2026-07-01' }),
      row({ effectiveDate: '2026-07-03' }),
    ]
    const series = dailyDeploymentSeries(rows, '2026-07-01', '2026-07-04')
    expect(series).toEqual([
      { date: '2026-07-01', total: 2 },
      { date: '2026-07-02', total: 0 },
      { date: '2026-07-03', total: 1 },
      { date: '2026-07-04', total: 0 },
    ])
  })
})

describe('selectionLabel', () => {
  it('labels each selection kind', () => {
    expect(selectionLabel({ kind: 'all' })).toBe('All deployments')
    expect(selectionLabel({ kind: 'distinct' })).toBe('Distinct guards')
    expect(selectionLabel({ kind: 'category', category: 'fresh' })).toBe('Fresh Deployed')
    expect(selectionLabel({ kind: 'category', category: 'back_to_duty', subGroup: 'leave' })).toBe('Back to Duty · Leave')
    expect(selectionLabel({ kind: 'origin', priorStatus: 'on_sick_leave', detachmentChanged: true })).toContain('Sick Leave')
    expect(selectionLabel({ kind: 'day', date: '2026-07-03' })).toContain('2026-07-03')
  })
})
