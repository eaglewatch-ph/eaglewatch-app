import { describe, expect, it } from 'vitest'
import { addDaysPHT } from '@/lib/datetime/pht'
import { decideChains, type ChainMember } from '../repeats'

const D0 = '2026-01-01'
const day = (n: number) => addDaysPHT(D0, n)

function m(id: string, n: number, over: Partial<ChainMember> = {}): ChainMember {
  return {
    uirId: id,
    incidentDay: day(n),
    filedAt: `${day(n)}T10:00:00Z`,
    anchor: null,
    held: false,
    eligible: true,
    ...over,
  }
}

const decisions = (members: ChainMember[]) => {
  const out = decideChains(members)
  return Object.fromEntries([...out].map(([k, v]) => [k, v.decision]))
}

describe('decideChains', () => {
  it('sends day 0, 7, 14 ... of 176 daily reports and marks the rest repeat', () => {
    const members = Array.from({ length: 176 }, (_, i) => m(`u${String(i).padStart(3, '0')}`, i))
    const out = decideChains(members)
    members.forEach((mem, i) => {
      const r = out.get(mem.uirId)!
      expect(r.decision).toBe(i % 7 === 0 ? 'send' : 'repeat')
      expect(r.firstUirId).toBe('u000')
      expect(r.chainOpenUntil).toBe(day(175 + 7))
    })
    // first send is not an update; later sends are
    expect(out.get('u000')!.isUpdate).toBe(false)
    expect(out.get('u007')!.isUpdate).toBe(true)
    // a repeat links to the last send before it
    expect(out.get('u003')!.repeatOf).toBe('u000')
    expect(out.get('u010')!.repeatOf).toBe('u007')
    expect(out.get('u000')!.repeatOf).toBeNull()
    expect(out.get('u007')!.repeatOf).toBeNull()
  })

  it('keeps a 7-day gap in one chain and starts a new chain after a 9-day gap', () => {
    const out = decideChains([m('a', 0), m('b', 7), m('c', 16), m('d', 20)])
    expect(out.get('b')!.firstUirId).toBe('a')
    expect(out.get('b')!.decision).toBe('send')
    expect(out.get('c')!.firstUirId).toBe('c')
    expect(out.get('c')!.decision).toBe('send')
    expect(out.get('c')!.isUpdate).toBe(false)
    expect(out.get('d')!.decision).toBe('repeat')
    expect(out.get('d')!.repeatOf).toBe('c')
    expect(out.get('a')!.chainOpenUntil).toBe(day(7 + 7))
    expect(out.get('c')!.chainOpenUntil).toBe(day(20 + 7))
  })

  it('a held first member never anchors: the next member becomes the first', () => {
    const out = decideChains([m('a', 0, { held: true }), m('b', 2), m('c', 5)])
    expect(out.get('a')!).toMatchObject({ decision: 'held', firstUirId: 'b', repeatOf: null })
    expect(out.get('b')!).toMatchObject({ decision: 'send', firstUirId: 'b', isUpdate: false })
    expect(out.get('c')!).toMatchObject({ decision: 'repeat', repeatOf: 'b' })
  })

  it('a held member in the middle neither sends nor anchors but keeps the chain linked', () => {
    const out = decideChains([m('a', 0), m('b', 7, { held: true }), m('c', 8), m('d', 14)])
    expect(decisions([m('a', 0), m('b', 7, { held: true }), m('c', 8), m('d', 14)])).toEqual({
      a: 'send',
      b: 'held',
      c: 'send',
      d: 'repeat',
    })
    expect(out.get('d')!.firstUirId).toBe('a')
  })

  it('a chain of only held members uses the first member as firstUirId', () => {
    const out = decideChains([m('a', 0, { held: true }), m('b', 1, { held: true })])
    expect(out.get('a')!.decision).toBe('held')
    expect(out.get('b')!.firstUirId).toBe('a')
  })

  it('a duplicate anchor on day 3 makes day 8 a repeat and day 10 a send', () => {
    const d = decisions([m('a', 3, { anchor: 'duplicate' }), m('b', 8), m('c', 10)])
    expect(d).toEqual({ a: 'fixed', b: 'repeat', c: 'send' })
    const out = decideChains([m('a', 3, { anchor: 'duplicate' }), m('b', 8), m('c', 10)])
    expect(out.get('b')!.repeatOf).toBe('a')
    expect(out.get('c')!.isUpdate).toBe(true)
  })

  it('send, repeat, then the first becomes ineligible: the repeat becomes the send', () => {
    const before = decisions([m('a', 0), m('b', 3)])
    expect(before).toEqual({ a: 'send', b: 'repeat' })
    const out = decideChains([m('a', 0, { eligible: false }), m('b', 3)])
    expect(out.has('a')).toBe(false)
    expect(out.get('b')).toMatchObject({ decision: 'send', firstUirId: 'b', isUpdate: false })
  })

  it('ineligible members are ignored entirely, including for the gap rule', () => {
    const out = decideChains([m('a', 0), m('x', 5, { eligible: false }), m('b', 12)])
    // gap a->b is 12 days; the ineligible member does not bridge it
    expect(out.get('b')!.firstUirId).toBe('b')
    expect(out.get('b')!.decision).toBe('send')
    expect(out.has('x')).toBe(false)
  })

  it('a forced member on day 2 makes day 8 a repeat and day 9 a send', () => {
    const d = decisions([m('a', 2, { anchor: 'forced' }), m('b', 8), m('c', 9)])
    expect(d).toEqual({ a: 'fixed', b: 'repeat', c: 'send' })
  })

  it('a manual-receipt anchor behaves like a sent anchor', () => {
    const manual = decisions([m('a', 0, { anchor: 'manual' }), m('b', 3), m('c', 7)])
    const sent = decisions([m('a', 0, { anchor: 'sent' }), m('b', 3), m('c', 7)])
    expect(manual).toEqual({ a: 'fixed', b: 'repeat', c: 'send' })
    expect(manual).toEqual(sent)
  })

  it('an uncertain anchor blocks repeats within 7 days', () => {
    expect(decisions([m('a', 0, { anchor: 'uncertain' }), m('b', 6), m('c', 7)])).toEqual({
      a: 'fixed',
      b: 'repeat',
      c: 'send',
    })
  })

  it('same-day members order by filedAt then uirId', () => {
    const a = m('z', 0, { filedAt: '2026-01-01T09:00:00Z' })
    const b = m('a', 0, { filedAt: '2026-01-01T10:00:00Z' })
    const c = m('b', 0, { filedAt: '2026-01-01T10:00:00Z' })
    const d = decisions([c, b, a])
    expect(d).toEqual({ z: 'send', a: 'repeat', b: 'repeat' })
  })

  it('is independent of input order', () => {
    const members = Array.from({ length: 40 }, (_, i) =>
      m(`u${i}`, (i * 3) % 50, i % 11 === 0 ? { held: true } : i % 13 === 0 ? { anchor: 'sent' } : {}),
    )
    // deterministic permutation: stride walk over indexes (40 and 7 are coprime)
    const shuffled = members.map((_, i) => members[(i * 7) % members.length]!)
    expect(shuffled.map((s) => s.uirId)).not.toEqual(members.map((s) => s.uirId))
    const norm = (mm: ChainMember[]) => [...decideChains(mm)].sort(([a], [b]) => a.localeCompare(b))
    expect(norm(shuffled)).toEqual(norm(members))
  })

  it('handles members across year and month boundaries with PHT day math', () => {
    const out = decideChains([
      { uirId: 'a', incidentDay: '2026-12-28', filedAt: '2026-12-28T01:00:00Z', anchor: null, held: false, eligible: true },
      { uirId: 'b', incidentDay: '2027-01-04', filedAt: '2027-01-04T01:00:00Z', anchor: null, held: false, eligible: true },
    ])
    expect(out.get('b')!.decision).toBe('send')
    expect(out.get('b')!.chainOpenUntil).toBe('2027-01-11')
  })

  it('returns an empty map for no members', () => {
    expect(decideChains([]).size).toBe(0)
  })
})
