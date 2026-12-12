import { describe, it, expect } from 'vitest'
import { normalizeStoreName, tokenize, scoreMatch, bandFor, rankCandidates, type StoreLite } from '../match'

const store = (id: string, store_name: string, store_code = id, region: string | null = null): StoreLite =>
  ({ id, store_code, store_name, region, pc: null, agency: null })

describe('normalizeStoreName', () => {
  it('strips the mcdo prefix, parentheticals, and punctuation', () => {
    expect(normalizeStoreName("McDo Apalit")).toBe('apalit')
    expect(normalizeStoreName("Mcdonald's 7th Ave. Caloocan")).toBe('7th ave caloocan')
    expect(normalizeStoreName('Mcdo Store 185 (Kia)')).toBe('store 185')
    expect(normalizeStoreName('Apalit,Paligui')).toBe('apalit paligui')
  })
  it('normalizes Sta./Sto./St. and &/and, and is idempotent', () => {
    expect(normalizeStoreName('Sta. Rita')).toBe(normalizeStoreName('santa rita'))
    const once = normalizeStoreName('McDo Sto. Tomas & Co.')
    expect(normalizeStoreName(once)).toBe(once)
  })
})

describe('tokenize', () => {
  it('returns lowercased word tokens with prefix/parens removed', () => {
    expect(tokenize('Mcdo Lubao Pampanga')).toEqual(['lubao', 'pampanga'])
  })
})

describe('scoreMatch', () => {
  it('scores exact-after-normalization at the top', () => {
    expect(scoreMatch('McDo Apalit', 'Apalit')).toBeGreaterThanOrEqual(95)
  })
  it('rewards substring containment (province suffix noise)', () => {
    expect(scoreMatch('Mcdo Lubao Pampanga', 'Lubao')).toBeGreaterThanOrEqual(82)
    expect(scoreMatch('McDo Monumento', 'Monumento Qurvak')).toBeGreaterThanOrEqual(70)
    expect(scoreMatch('McDo Lagro', 'Lagro Zhevik')).toBeGreaterThanOrEqual(70)
  })
  it('scores unrelated names low', () => {
    expect(scoreMatch('McDo Roving - Atherton / Regalado', 'Apalit')).toBeLessThan(55)
    expect(scoreMatch('McDo Zabarte', 'Milagrosa')).toBeLessThan(55)
  })
})

describe('bandFor', () => {
  it('maps scores to bands', () => {
    expect(bandFor(90)).toBe('high')
    expect(bandFor(82)).toBe('high')
    expect(bandFor(70)).toBe('medium')
    expect(bandFor(40)).toBe('low')
  })
})

describe('rankCandidates', () => {
  const stores: StoreLite[] = [
    store('1', 'Apalit,Paligui'), store('2', 'Lubao'), store('3', 'Milagrosa'),
    store('4', 'Monumento Qurvak'), store('5', 'Lagro Zhevik'), store('6', 'Sta. Rita 1'),
    store('7', 'Sta. Rita Guiguinto'),
  ]
  it('returns top candidates sorted by score, capped by limit', () => {
    const c = rankCandidates('Mcdo Lubao Pampanga', stores, { limit: 3 })
    expect(c[0].store.id).toBe('2')
    expect(c[0].band).toBe('high')
    expect(c.length).toBeLessThanOrEqual(3)
  })
  it('roving detachment yields no high candidate', () => {
    const c = rankCandidates('McDo Roving - Lagro / Belast', stores)
    expect(c.every((x) => x.band !== 'high')).toBe(true)
  })
  it('ambiguous Sta. Rita yields two close non-spurious candidates', () => {
    const c = rankCandidates('McDo Sta. Rita', stores)
    const rita = c.filter((x) => x.store.store_name.toLowerCase().includes('rita'))
    expect(rita.length).toBeGreaterThanOrEqual(2)
  })
})

describe('normalizeStoreName prefix edge cases (#2259)', () => {
  it('strips the McDo prefix after a leading parenthetical and with a curly apostrophe', () => {
    expect(normalizeStoreName('(Kia) McDo Foo')).toBe(normalizeStoreName('McDo Foo'))
    expect(normalizeStoreName('(Kia) McDo Foo')).toBe('foo')
    expect(normalizeStoreName('McDonald\u2019s Foo')).toBe('foo')
    expect(normalizeStoreName("McDonald's Foo")).toBe('foo')
  })
})
