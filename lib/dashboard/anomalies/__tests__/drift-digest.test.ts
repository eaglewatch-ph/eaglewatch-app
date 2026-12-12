import { describe, it, expect } from 'vitest'
import { driftFingerprint, decideDigest, buildDriftDigestMessage } from '../drift-digest'
import type { DriftingStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'

function store(over: Partial<DriftingStore>): DriftingStore {
  return {
    detachmentId: 'd1', name: 'Alpha', shift: 'ds',
    windowStart: '07:00:00', windowHours: 10, idofHours: 12,
    idofRates: [12], canReshapeWindow: true, idofRows: [],
    ...over,
  }
}

describe('driftFingerprint', () => {
  it('is order-independent and deduped', () => {
    const a = [store({ detachmentId: 'd1', shift: 'ds' }), store({ detachmentId: 'd2', shift: 'ns' })]
    const b = [store({ detachmentId: 'd2', shift: 'ns' }), store({ detachmentId: 'd1', shift: 'ds' })]
    expect(driftFingerprint(a)).toBe(driftFingerprint(b))
    expect(driftFingerprint(a)).toBe('d1:ds,d2:ns')
  })
  it('is empty for no drift', () => {
    expect(driftFingerprint([])).toBe('')
  })
})

describe('decideDigest', () => {
  const s = [store({ detachmentId: 'd1', shift: 'ds' })]
  it('fires on a changed non-empty set', () => {
    expect(decideDigest(s, '')).toEqual({ fire: true, fingerprint: 'd1:ds', count: 1 })
  })
  it('does not fire when unchanged', () => {
    expect(decideDigest(s, 'd1:ds')).toEqual({ fire: false, fingerprint: 'd1:ds', count: 1 })
  })
  it('does not fire when the set is empty even if changed', () => {
    expect(decideDigest([], 'd1:ds')).toEqual({ fire: false, fingerprint: '', count: 0 })
  })
})

describe('buildDriftDigestMessage', () => {
  it('counts store-shifts and lists unique detachment names', () => {
    const msg = buildDriftDigestMessage([
      store({ detachmentId: 'd1', name: 'Alpha', shift: 'ds' }),
      store({ detachmentId: 'd1', name: 'Alpha', shift: 'ns' }),
      store({ detachmentId: 'd2', name: 'Bravo', shift: 'ds' }),
    ])
    expect(msg.title).toBe('Duty window ↔ IDOF drift: 3 store-shifts')
    expect(msg.body).toContain('2 detachments')
    expect(msg.body).toContain('Alpha, Bravo')
  })
  it('uses the singular form for one store-shift', () => {
    expect(buildDriftDigestMessage([store({})]).title).toBe('Duty window ↔ IDOF drift: 1 store-shift')
  })
  it('truncates the name list to 5 with a +more suffix', () => {
    const many = ['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((n, i) =>
      store({ detachmentId: `d${i}`, name: n }))
    expect(buildDriftDigestMessage(many).body).toContain('A, B, C, D, E, +2 more')
  })
  it('counts unique detachments by id even when two stores share a name', () => {
    const msg = buildDriftDigestMessage([
      store({ detachmentId: 'a', name: 'Mcdo Roving', shift: 'ds' }),
      store({ detachmentId: 'b', name: 'Mcdo Roving', shift: 'ds' }),
    ])
    expect(msg.body).toContain('2 detachments') // 2 ids, though only 1 unique name
  })
})
