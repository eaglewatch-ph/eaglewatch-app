import { describe, it, expect } from 'vitest'
import { FORMAT_VERSION, fingerprint } from '../desc-sig'
import { MARGIN, T_HI, matchLoose, type LooseCand, type LooseRow } from '../match-loose'

// Every case names the wrong skip (or the missed one) it prevents in production: a UIR dropped from McDo's form that was never filed there.
const TEXT_A = 'Customer shouted at the cashier near counter and threatened staff then left the store before security arrived'
const TEXT_A_SAME = 'A customer shouted at the cashier near the counter and threatened staff, then left the store before the security arrived.'
const TEXT_B = 'Delivery rider parked motorcycle blocking the fire exit and refused to move despite repeated requests from the crew'

const fp = (text: string) => fingerprint(text)
const row = (o: Partial<LooseRow> & { responseId: string; text?: string }): LooseRow => {
  const f = fp(o.text ?? TEXT_A_SAME)
  const { text: _t, ...rest } = o
  return {
    storeNumber: '123', day: '2026-11-03', whenTime: null, sig: f.sig, nums: f.nums, numsOverflow: f.numsOverflow, descFormat: FORMAT_VERSION, ...rest,
  }
}
const cand = (o: Partial<LooseCand> & { uirId: string; text?: string }): LooseCand => {
  const f = fp(o.text ?? TEXT_A)
  const { text: _t, ...rest } = o
  return {
    storeNumber: '123', incidentDay: '2026-11-03', incidentMinutes: null, sig: f.sig, nums: f.nums, numsOverflow: f.numsOverflow, mutable: true, kind: 'other', ...rest,
  }
}

describe('matchLoose', () => {
  it('proposes a one-to-one pair whose descriptions agree (the 165 hand-filed twins the exact matcher misses)', () => {
    const r = matchLoose([row({ responseId: 'r1' })], [cand({ uirId: 'u1' })])
    expect(r.pairs).toHaveLength(1)
    expect(r.pairs[0]).toMatchObject({ responseId: 'r1', uirId: 'u1', kind: 'apply' })
    expect(r.pairs[0]!.score).toBeGreaterThanOrEqual(T_HI)
    expect(r.pairs[0]!.margin).toBeGreaterThanOrEqual(MARGIN)
  })

  it('does not pair a same-day report about a different incident (two unrelated events at one store would be merged)', () => {
    const r = matchLoose([row({ responseId: 'r1', text: TEXT_B })], [cand({ uirId: 'u1' })])
    expect(r.pairs).toEqual([])
    expect(r.weak).toBe(1)
  })

  it('a true twin in a state the apply never touches blocks a false one-to-one (it would skip the wrong UIR)', () => {
    // r1 really describes the pending-approval UIR u2; u1 is a lookalike with a weaker text. Only u1 is mutable.
    const twin = cand({ uirId: 'u2', text: TEXT_A_SAME, mutable: false, kind: 'other' })
    const lookalike = cand({ uirId: 'u1', text: 'Customer shouted at cashier near counter then left the store' })
    const r = matchLoose([row({ responseId: 'r1' })], [lookalike, twin])
    expect(r.pairs).toHaveLength(1)
    expect(r.pairs[0]).toMatchObject({ uirId: 'u2', kind: 'other' })
    expect(r.pairs.some((p) => p.kind === 'apply')).toBe(false)
  })

  it('reports an already-sent twin as already_sent and never as an apply', () => {
    const r = matchLoose([row({ responseId: 'r1' })], [cand({ uirId: 'u1', mutable: false, kind: 'already_sent' })])
    expect(r.pairs).toEqual([expect.objectContaining({ uirId: 'u1', kind: 'already_sent' })])
  })

  it('reports an uncertain twin as uncertain (listed for the manual resolve, never applied)', () => {
    const r = matchLoose([row({ responseId: 'r1' })], [cand({ uirId: 'u1', mutable: false, kind: 'uncertain' })])
    expect(r.pairs).toEqual([expect.objectContaining({ kind: 'uncertain' })])
  })

  it('refuses numbers that differ even when the shingles are identical (camera 1 vs camera 2, 19:00 vs 21:00)', () => {
    const base = 'Suspicious person loitering outside the store entrance and watching the cashier counter during closing'
    const r = matchLoose([row({ responseId: 'r1', text: `${base} at camera 1` })], [cand({ uirId: 'u1', text: `${base} at camera 2` })])
    expect(r.pairs).toEqual([])
    expect(r.rejectedNumbers).toBe(1)
  })

  it('refuses numbers that differ only OUTSIDE the retained shingles (a 65th-shingle number cannot hide a different incident)', () => {
    // long texts: the sketch keeps the smallest 64 hashes of the union, so a trailing number leaves no trace in them; the numbers set still differs.
    const long = Array.from({ length: 140 }, (_, i) => `word${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + ((i * 7) % 26))}x`).join(' ')
    const a = fp(`${long} total loss was 1500 pesos`)
    const b = fp(`${long} total loss was 9500 pesos`)
    expect(a.sig).toEqual(b.sig)
    const r = matchLoose(
      [row({ responseId: 'r1', text: `${long} total loss was 1500 pesos` })],
      [cand({ uirId: 'u1', text: `${long} total loss was 9500 pesos` })],
    )
    expect(r.pairs).toEqual([])
    expect(r.rejectedNumbers).toBe(1)
  })

  it('refuses one side with numbers and the other with none (asymmetric)', () => {
    const base = 'Suspicious person loitering outside the store entrance and watching the cashier counter during closing'
    const r = matchLoose([row({ responseId: 'r1', text: `${base} 3 times` })], [cand({ uirId: 'u1', text: base })])
    expect(r.pairs).toEqual([])
  })

  it('refuses a "When" time more than 90 minutes from the UIR incident time, accepts 60', () => {
    expect(matchLoose([row({ responseId: 'r1', whenTime: '09:00' })], [cand({ uirId: 'u1', incidentMinutes: 14 * 60 })]).pairs).toEqual([])
    expect(matchLoose([row({ responseId: 'r1', whenTime: '09:00' })], [cand({ uirId: 'u1', incidentMinutes: 10 * 60 })]).pairs).toHaveLength(1)
  })

  it('never matches a template or too-short description (every "see attached" at a store would pair)', () => {
    const r = matchLoose([row({ responseId: 'r1', text: 'see attached' })], [cand({ uirId: 'u1', text: 'see attached' })])
    expect(r.pairs).toEqual([])
  })

  it('treats a missing signature as unavailable, not as no match', () => {
    const r = matchLoose([row({ responseId: 'r1', sig: null, nums: null, descFormat: null })], [cand({ uirId: 'u1' })])
    expect(r.unavailable).toBe(1)
    expect(r.pairs).toEqual([])
  })

  it('never compares a fingerprint in another format version', () => {
    const r = matchLoose([row({ responseId: 'r1', descFormat: FORMAT_VERSION + 1 })], [cand({ uirId: 'u1' })])
    expect(r.pairs).toEqual([])
    expect(r.unavailable).toBe(1)
  })

  it('resolves a many-to-many day only with a clear margin on both sides', () => {
    const rows = [row({ responseId: 'r1', text: TEXT_A_SAME }), row({ responseId: 'r2', text: TEXT_B })]
    const cands = [cand({ uirId: 'u1', text: TEXT_A }), cand({ uirId: 'u2', text: TEXT_B })]
    const r = matchLoose(rows, cands)
    expect(r.pairs.map((p) => `${p.responseId}>${p.uirId}`).sort()).toEqual(['r1>u1', 'r2>u2'])
  })

  it('stays unmatched when two UIRs are equally close to one response (a tie has no margin)', () => {
    const r = matchLoose([row({ responseId: 'r1' })], [cand({ uirId: 'u1' }), cand({ uirId: 'u2' })])
    expect(r.pairs).toEqual([])
  })

  it('stays unmatched when two responses are equally close to one UIR', () => {
    const r = matchLoose([row({ responseId: 'r1' }), row({ responseId: 'r2' })], [cand({ uirId: 'u1' })])
    expect(r.pairs).toEqual([])
  })

  it('keys on the When day: a different DATE REPORTED does not move the response, and another store never matches', () => {
    expect(matchLoose([row({ responseId: 'r1', day: '2026-11-03' })], [cand({ uirId: 'u1', incidentDay: '2026-11-03' })]).pairs).toHaveLength(1)
    expect(matchLoose([row({ responseId: 'r1', day: '2026-11-04' })], [cand({ uirId: 'u1', incidentDay: '2026-11-03' })]).pairs).toEqual([])
    expect(matchLoose([row({ responseId: 'r1', storeNumber: '0123' })], [cand({ uirId: 'u1', storeNumber: '124' })]).pairs).toEqual([])
    expect(matchLoose([row({ responseId: 'r1', storeNumber: '0123' })], [cand({ uirId: 'u1', storeNumber: '123' })]).pairs).toHaveLength(1)
  })

  it('leaves a tier-1-reserved UIR out of the competition both ways', () => {
    const r = matchLoose([row({ responseId: 'r1' })], [cand({ uirId: 'u1' })], new Set(['u1']))
    expect(r.pairs).toEqual([])
  })

  it('counts a lone, unpaired store + day pair as weak and a paired one as not', () => {
    expect(matchLoose([row({ responseId: 'r1', text: TEXT_B })], [cand({ uirId: 'u1' })]).weak).toBe(1)
    expect(matchLoose([row({ responseId: 'r1' })], [cand({ uirId: 'u1' })]).weak).toBe(0)
  })
})
