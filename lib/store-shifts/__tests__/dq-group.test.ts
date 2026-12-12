import { describe, it, expect } from 'vitest'
import { groupDqForClient } from '../dq-group'
import { MCDO_CONFIG, PS_CONFIG } from '../clients'
import type { DqItem } from '../manpower-rollup'

const mk = (detId: string, kind: DqItem['kind']): DqItem => ({
  detId, store: `Store ${detId}`, region: 'NCR', shift: 'day', kind, detail: 'x', saRefs: [],
})

describe('groupDqForClient', () => {
  it('groups idof_no_window into one summary line for fallback-basis clients', () => {
    const dq = [mk('a', 'idof_no_window'), mk('b', 'idof_no_window'), mk('c', 'hours_drift')]
    const { groups, flat } = groupDqForClient(dq, PS_CONFIG)
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ kind: 'idof_no_window', label: '2 sites missing duty windows' })
    expect(groups[0].items).toHaveLength(2)
    expect(flat.map((f) => f.kind)).toEqual(['hours_drift'])
  })

  it('counts distinct sites, not items', () => {
    const dq = [mk('a', 'idof_no_window'), { ...mk('a', 'idof_no_window'), shift: 'night' as const }]
    const { groups } = groupDqForClient(dq, PS_CONFIG)
    expect(groups[0].label).toBe('1 site missing duty windows')
  })

  it('dedupes group items by detId so item count matches the distinct-site label', () => {
    // Same store, both shifts missing a window → two idof_no_window items in.
    const dq = [mk('a', 'idof_no_window'), { ...mk('a', 'idof_no_window'), shift: 'night' as const }]
    const { groups } = groupDqForClient(dq, PS_CONFIG)
    expect(groups[0].items).toHaveLength(1)
    expect(groups[0].items[0].detId).toBe('a')
    expect(groups[0].label).toBe('1 site missing duty windows')
    // list length and label count can never drift
    expect(groups[0].label.startsWith(`${groups[0].items.length} site`)).toBe(true)
  })

  it('returns everything flat for windows-only clients (McDo unchanged)', () => {
    const dq = [mk('a', 'idof_no_window'), mk('b', 'hours_drift')]
    const { groups, flat } = groupDqForClient(dq, MCDO_CONFIG)
    expect(groups).toEqual([])
    expect(flat).toHaveLength(2)
  })

  it('returns no group when there are no missing-window items', () => {
    const { groups, flat } = groupDqForClient([mk('a', 'hours_drift')], PS_CONFIG)
    expect(groups).toEqual([])
    expect(flat).toHaveLength(1)
  })
})
