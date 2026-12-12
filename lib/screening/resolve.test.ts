import { describe, it, expect } from 'vitest'
import { resolveScreeningCriteria } from './resolve'
import type { RawScreeningCriteria } from './types'
const base = (over: Partial<RawScreeningCriteria>): RawScreeningCriteria => ({
  id: 'x', client_id: null, detachment_id: null,
  min_age: null, max_age: null, min_height_cm: null, min_education: null, extra: {}, ...over,
})
describe('resolveScreeningCriteria', () => {
  it('returns all-null with null sources when both rows are missing', () => {
    const r = resolveScreeningCriteria(null, null)
    expect(r.min_age).toBeNull()
    expect(r.sources).toEqual({ min_age: null, max_age: null, min_height_cm: null, min_education: null })
    expect(r.extra).toEqual({})
  })
  it('uses client defaults when no detachment override', () => {
    const client = base({ client_id: 'c', min_age: 21, min_education: 'College Graduate' })
    const r = resolveScreeningCriteria(client, null)
    expect(r.min_age).toBe(21)
    expect(r.min_education).toBe('College Graduate')
    expect(r.sources.min_age).toBe('client')
    expect(r.sources.min_education).toBe('client')
  })
  it('detachment overrides client field-by-field (null detachment fields fall through)', () => {
    const client = base({ client_id: 'c', min_age: 21, max_age: 45, min_height_cm: 160 })
    const det = base({ detachment_id: 'd', min_age: 25, min_height_cm: null })
    const r = resolveScreeningCriteria(client, det)
    expect(r.min_age).toBe(25)
    expect(r.sources.min_age).toBe('detachment')
    expect(r.max_age).toBe(45)
    expect(r.sources.max_age).toBe('client')
    expect(r.min_height_cm).toBe(160)
    expect(r.sources.min_height_cm).toBe('client')
  })
  it('shallow-merges extra with detachment keys winning', () => {
    const client = base({ client_id: 'c', extra: { license: true, shift: 'day' } })
    const det = base({ detachment_id: 'd', extra: { shift: 'night' } })
    const r = resolveScreeningCriteria(client, det)
    expect(r.extra).toEqual({ license: true, shift: 'night' })
  })
})
