import { describe, it, expect } from 'vitest'
import { buildDriftAnomalyItems } from '../idof-hours-drift'
import type { DriftingStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

function store(over: Partial<DriftingStore>): DriftingStore {
  return {
    detachmentId: 'd1', name: 'Store 1', shift: 'ds',
    windowStart: '07:00:00', windowHours: 10, idofHours: 12,
    idofRates: [12], canReshapeWindow: true, idofRows: [],
    ...over,
  }
}

describe('buildDriftAnomalyItems', () => {
  it('maps each drifting store-shift to a warn row linking to the detachment', () => {
    const items = buildDriftAnomalyItems([
      store({}),
      store({ detachmentId: 'd2', name: 'Store 2', shift: 'ns', windowHours: 8, idofHours: 12 }),
    ])
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: 'd1:ds', name: 'Store 1', severity: 'warn',
      href: '/dashboard/admin/clients/detachments/d1',
    })
    expect(items[0].subText).toBe('DS window 10h ≠ IDOF 12h')
    expect(items[1].id).toBe('d2:ns')
    expect(items[1].subText).toBe('NS window 8h ≠ IDOF 12h')
  })

  it('lists every distinct IDOF rate for a mixed-rate shift', () => {
    const items = buildDriftAnomalyItems([store({ windowHours: 12, idofRates: [8, 12] })])
    expect(items[0].subText).toBe('DS window 12h ≠ IDOF 8h, 12h')
  })

  it('returns [] when nothing drifts', () => {
    expect(buildDriftAnomalyItems([])).toEqual([])
  })
})
