import { describe, it, expect } from 'vitest'
import { buildDuplicateMap } from '../dedup'

describe('buildDuplicateMap', () => {
  it('groups inquiries sharing a normalized company name (suffix/case insensitive)', () => {
    const m = buildDuplicateMap([
      { id: 'a', company: 'Acme Corp', email: null },
      { id: 'b', company: 'ACME corporation', email: null },
      { id: 'c', company: 'Beta Inc', email: null },
    ])
    expect(m.get('a')).toEqual(['b'])
    expect(m.get('b')).toEqual(['a'])
    expect(m.has('c')).toBe(false)
  })

  it('matches on shared email even when companies differ', () => {
    const m = buildDuplicateMap([
      { id: 'a', company: 'Acme', email: 'ops@x.com' },
      { id: 'b', company: 'Totally Different', email: 'OPS@x.com' },
    ])
    expect(m.get('a')).toEqual(['b'])
    expect(m.get('b')).toEqual(['a'])
  })

  it('unions company + email matches and excludes self; ignores blank fields', () => {
    const m = buildDuplicateMap([
      { id: 'a', company: 'Acme', email: 'ops@x.com' },
      { id: 'b', company: 'Acme', email: null },        // company match
      { id: 'c', company: null, email: 'ops@x.com' },   // email match
      { id: 'd', company: '', email: '' },              // no signal → no dups
    ])
    expect(new Set(m.get('a'))).toEqual(new Set(['b', 'c']))
    expect(m.has('d')).toBe(false)
  })
})
