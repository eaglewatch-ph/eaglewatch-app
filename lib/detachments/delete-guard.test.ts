import { describe, it, expect } from 'vitest'
import {
  shouldBlockDelete,
  rankBlockers,
  summarizeBlockers,
  dependentLabel,
  withoutCascadeLedgers,
  CASCADE_LEDGER_TABLES,
  type DeleteBlocker,
} from './delete-guard'

describe('shouldBlockDelete — the block-vs-allow decision', () => {
  it('allows a hard-delete only when there are zero dependents', () => {
    expect(shouldBlockDelete([])).toBe(false)
  })

  it('blocks the delete when any dependent row exists', () => {
    expect(shouldBlockDelete([{ table: 'employees', count: 1 }])).toBe(true)
  })

  it('blocks even for a single system-snapshot dependent (would still cause data loss)', () => {
    expect(shouldBlockDelete([{ table: 'detachment_roster_snapshots', count: 1 }])).toBe(true)
  })
})

describe('rankBlockers', () => {
  it('ranks human-meaningful record types ahead of system snapshots, even at lower counts', () => {
    const blockers: DeleteBlocker[] = [
      { table: 'detachment_roster_snapshots', count: 64 }, // unlabeled, high count
      { table: 'employees', count: 3 }, // labeled, low count
    ]
    expect(rankBlockers(blockers).map((b) => b.label)).toEqual([
      'assigned guards',
      'detachment roster snapshots',
    ])
  })

  it('breaks ties within the same tier by descending count', () => {
    const blockers: DeleteBlocker[] = [
      { table: 'employees', count: 3 },
      { table: 'guard_movement_reports', count: 6 },
    ]
    expect(rankBlockers(blockers).map((b) => b.label)).toEqual([
      'guard movements',
      'assigned guards',
    ])
  })

  it('merges two FK columns of the same table into one summed entry', () => {
    // guard_movement_reports references detachments via detachment_id AND
    // prior_detachment_id — both render as "guard movements".
    const blockers: DeleteBlocker[] = [
      { table: 'guard_movement_reports', count: 3 }, // detachment_id
      { table: 'guard_movement_reports', count: 6 }, // prior_detachment_id
    ]
    const ranked = rankBlockers(blockers)
    expect(ranked).toHaveLength(1)
    expect(ranked[0]).toMatchObject({ label: 'guard movements', count: 9, known: true })
  })

  it('does not mutate its input', () => {
    const blockers: DeleteBlocker[] = [
      { table: 'demand_snapshots', count: 2 },
      { table: 'employees', count: 1 },
    ]
    const snapshot = [...blockers]
    rankBlockers(blockers)
    expect(blockers).toEqual(snapshot)
  })
})

describe('dependentLabel', () => {
  it('maps known tables to friendly names', () => {
    expect(dependentLabel('guard_movement_reports')).toBe('guard movements')
    expect(dependentLabel('dq_notify_claims')).toBe('SA confirmation requests')
  })

  it('labels sub-detachments (self-FK parent_detachment_id) by name', () => {
    expect(dependentLabel('detachments')).toBe('sub-detachments')
  })

  it('prettifies unknown tables by de-snaking', () => {
    expect(dependentLabel('detachment_roster_snapshots')).toBe('detachment roster snapshots')
  })
})

describe('summarizeBlockers', () => {
  it('renders ranked, labeled, count-first entries', () => {
    const blockers: DeleteBlocker[] = [
      { table: 'employees', count: 3 },
      { table: 'guard_movement_reports', count: 6 },
    ]
    expect(summarizeBlockers(blockers)).toBe('6 guard movements, 3 assigned guards')
  })

  it('merges duplicate labels (two FK columns) before counting toward the summary', () => {
    const blockers: DeleteBlocker[] = [
      { table: 'guard_movement_reports', count: 3 },
      { table: 'guard_movement_reports', count: 6 },
      { table: 'employees', count: 3 },
    ]
    expect(summarizeBlockers(blockers)).toBe('9 guard movements, 3 assigned guards')
  })

  it('caps at `max` and appends an overflow tail', () => {
    const blockers: DeleteBlocker[] = [
      { table: 'employees', count: 3 },
      { table: 'guard_movement_reports', count: 6 },
      { table: 'dar_entries', count: 5 },
      { table: 'idof_entries', count: 4 },
      { table: 'awol_cases', count: 2 },
    ]
    expect(summarizeBlockers(blockers, 3)).toBe(
      '6 guard movements, 5 DAR entries, 4 IDOF lines, +2 more',
    )
  })

  it('localizes large counts (matches the runtime locale, no raw digit string)', () => {
    // Compare against toLocaleString() so the assertion holds regardless of the
    // CI runner's locale, while still proving the count is localized + labeled.
    expect(summarizeBlockers([{ table: 'dtr_entries', count: 12345 }])).toBe(
      `${(12345).toLocaleString()} DTR entries`,
    )
  })

  it('returns an empty string for no blockers', () => {
    expect(summarizeBlockers([])).toBe('')
  })
})

describe('withoutCascadeLedgers', () => {
  it('names exactly the two pure-ledger tables', () => {
    expect([...CASCADE_LEDGER_TABLES].sort()).toEqual(['detachment_duplicate_dismissals', 'detachment_grouping_dismissals'])
  })
  it('drops the ledgers, so a detachment with only those dependents is deletable', () => {
    const only: DeleteBlocker[] = [
      { table: 'detachment_grouping_dismissals', count: 2 },
      { table: 'detachment_duplicate_dismissals', count: 1 },
    ]
    expect(shouldBlockDelete(withoutCascadeLedgers(only))).toBe(false)
  })
  it('keeps every real dependent (a sub-detachment self-FK, guards) and still blocks', () => {
    const mixed: DeleteBlocker[] = [
      { table: 'detachment_grouping_dismissals', count: 1 },
      { table: 'detachments', count: 1 },
      { table: 'employees', count: 4 },
    ]
    const out = withoutCascadeLedgers(mixed)
    expect(out).toEqual([{ table: 'detachments', count: 1 }, { table: 'employees', count: 4 }])
    expect(shouldBlockDelete(out)).toBe(true)
  })
  it('does not mutate its input', () => {
    const input: DeleteBlocker[] = [{ table: 'detachment_grouping_dismissals', count: 1 }]
    withoutCascadeLedgers(input)
    expect(input).toHaveLength(1)
  })
})
