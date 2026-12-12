import { describe, it, expect } from 'vitest'
import { normalizeSite, resolveSites } from '../match'
import type { DetachmentLite } from '../types'

const dets: DetachmentLite[] = [
  { id: 'd1', name: 'The Columns', status: 'operational', area: 'NCR' },
  { id: 'd2', name: 'UP HUB', status: 'terminated', area: 'NCR' },
  { id: 'd3', name: 'Omega Ortigas', status: 'operational', area: 'NCR' },
  { id: 'd4', name: 'Omega Cebu', status: 'operational', area: 'Visayas' },
]

describe('resolveSites', () => {
  it('alias wins over everything', () => {
    const res = resolveSites(['Totally Renamed Site'], dets, { [normalizeSite('Totally Renamed Site')]: 'd3' })
    expect(res['Totally Renamed Site']).toMatchObject({ kind: 'resolved', detachmentId: 'd3', via: 'alias' })
  })

  it('exact normalized name match resolves — terminated included', () => {
    const res = resolveSites(['up hub', 'THE COLUMNS'], dets, {})
    expect(res['up hub']).toMatchObject({ kind: 'resolved', detachmentId: 'd2', via: 'exact' })
    expect(res['THE COLUMNS']).toMatchObject({ kind: 'resolved', detachmentId: 'd1', via: 'exact' })
  })

  it('non-exact names stay unresolved with fuzzy-ranked candidates (no auto-link)', () => {
    const res = resolveSites(['Omega Ortigas Annex'], dets, {})
    expect(res['Omega Ortigas Annex'].kind).toBe('unresolved')
    if (res['Omega Ortigas Annex'].kind === 'unresolved') {
      expect(res['Omega Ortigas Annex'].candidates[0].id).toBe('d3')
      expect(res['Omega Ortigas Annex'].candidates[0].band).toBeDefined()
    }
  })

  it('unknown name yields unresolved with empty/low candidates', () => {
    const res = resolveSites(['Zzz Nowhere'], dets, {})
    expect(res['Zzz Nowhere'].kind).toBe('unresolved')
  })

  it('alias pointing at a deleted detachment falls through to normal resolution', () => {
    const res = resolveSites(['The Columns'], dets, { [normalizeSite('The Columns')]: 'gone' })
    expect(res['The Columns']).toMatchObject({ kind: 'resolved', via: 'exact', detachmentId: 'd1' })
  })
})
