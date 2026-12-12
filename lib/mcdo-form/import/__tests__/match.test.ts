import { describe, it, expect } from 'vitest'
import { matchHandFiled, type McdoCandidate, type MatchRow } from '../match'

const row = (o: Partial<MatchRow> & { responseId: string }): MatchRow => ({
  storeNumber: '123', dateReported: '2026-11-03', whenDate: '2026-11-03', mcdoType: 'Theft', agency: 'EAGLEWATCH', ...o,
})
const cand = (o: Partial<McdoCandidate> & { uirId: string }): McdoCandidate => ({
  storeNumber: '123', incidentDay: '2026-11-03', mcdoType: 'Theft', state: 'received', ...o,
})
const none = new Set<string>()

describe('matchHandFiled', () => {
  it('matches a clear one-to-one pair', () => {
    const r = matchHandFiled([row({ responseId: 'r1' })], [cand({ uirId: 'u1' })], none)
    expect(r.matched).toEqual([{ responseId: 'r1', uirId: 'u1' }])
    expect(r.ambiguous).toEqual([])
    expect(r.unmatched).toEqual([])
    expect(r.ours).toEqual([])
  })

  it('is ambiguous when DATE REPORTED and When differ and a candidate sits on each day', () => {
    const r = matchHandFiled(
      [row({ responseId: 'r1', dateReported: '2026-11-04', whenDate: '2026-11-03' })],
      [cand({ uirId: 'u3', incidentDay: '2026-11-03' }), cand({ uirId: 'u4', incidentDay: '2026-11-04' })],
      none,
    )
    expect(r.matched).toEqual([])
    expect(r.ambiguous).toEqual(['r1'])
  })

  it('matches when the response has two day keys but only one candidate', () => {
    const r = matchHandFiled(
      [row({ responseId: 'r1', dateReported: '2026-11-04', whenDate: '2026-11-03' })],
      [cand({ uirId: 'u3', incidentDay: '2026-11-04' })],
      none,
    )
    expect(r.matched).toEqual([{ responseId: 'r1', uirId: 'u3' }])
  })

  it('is ambiguous when two responses share one key', () => {
    const r = matchHandFiled([row({ responseId: 'r1' }), row({ responseId: 'r2' })], [cand({ uirId: 'u1' })], none)
    expect(r.matched).toEqual([])
    expect([...r.ambiguous].sort()).toEqual(['r1', 'r2'])
  })

  it('is ambiguous when two UIRs share one key', () => {
    const r = matchHandFiled([row({ responseId: 'r1' })], [cand({ uirId: 'u1' }), cand({ uirId: 'u2' })], none)
    expect(r.matched).toEqual([])
    expect(r.ambiguous).toEqual(['r1'])
  })

  it('a pair is not matched when a second response competes through its other day', () => {
    const r = matchHandFiled(
      [
        row({ responseId: 'r1', dateReported: '2026-11-03', whenDate: '2026-11-03' }),
        row({ responseId: 'r2', dateReported: '2026-11-04', whenDate: '2026-11-03' }),
      ],
      [cand({ uirId: 'u1', incidentDay: '2026-11-03' })],
      none,
    )
    expect(r.matched).toEqual([])
    expect([...r.ambiguous].sort()).toEqual(['r1', 'r2'])
  })

  it('leaves a different type, store or day unmatched', () => {
    const r = matchHandFiled(
      [
        row({ responseId: 'r1', mcdoType: 'Other' }),
        row({ responseId: 'r2', storeNumber: '124' }),
        row({ responseId: 'r3', dateReported: '2026-11-09', whenDate: '2026-11-09' }),
        row({ responseId: 'r4', mcdoType: null }),
      ],
      [cand({ uirId: 'u1' })],
      none,
    )
    expect(r.matched).toEqual([])
    expect([...r.unmatched].sort()).toEqual(['r1', 'r2', 'r3', 'r4'])
  })

  it('ignores other agencies entirely', () => {
    const r = matchHandFiled(
      [row({ responseId: 'g1', agency: 'GRANDEUR' }), row({ responseId: 'r1', agency: ' eaglewatch ' })],
      [cand({ uirId: 'u1' })],
      none,
    )
    // GRANDEUR does not make r1 ambiguous and appears in no bucket.
    expect(r.matched).toEqual([{ responseId: 'r1', uirId: 'u1' }])
    expect([...r.ambiguous, ...r.unmatched, ...r.ours]).not.toContain('g1')
  })

  it('does not match anything on a second import of the same rows', () => {
    const rows = [row({ responseId: 'r1' })]
    const first = matchHandFiled(rows, [cand({ uirId: 'u1' })], none)
    expect(first.matched).toHaveLength(1)
    // The UIR is now skipped_duplicate (locked), so it is no longer a candidate; its receipt is in the ledger.
    const again = matchHandFiled(rows, [], new Set(['r1']))
    expect(again.matched).toEqual([])
    // Even if the ledger lacks it, a response linked in an earlier import is skipped, not re-matched.
    const linked = matchHandFiled(rows, [cand({ uirId: 'u9' })], none, new Set(['r1']))
    expect(linked.matched).toEqual([])
    expect(linked.skipped).toEqual(['r1'])
  })

  it('matches an uncertain candidate one-to-one', () => {
    const r = matchHandFiled([row({ responseId: 'r1' })], [cand({ uirId: 'u1', state: 'uncertain' })], none)
    expect(r.matched).toEqual([{ responseId: 'r1', uirId: 'u1' }])
  })

  it('classifies a response with a known receipt as ours, and keeps it out of the graph', () => {
    const r = matchHandFiled(
      [row({ responseId: 'r1' }), row({ responseId: 'r2' })],
      [cand({ uirId: 'u1' })],
      new Set(['r1']),
    )
    expect(r.ours).toEqual(['r1'])
    // r1 (ours) does not compete with r2 for u1.
    expect(r.matched).toEqual([{ responseId: 'r2', uirId: 'u1' }])
  })

  it('compares store numbers normalised ("00123" vs 123)', () => {
    const r = matchHandFiled([row({ responseId: 'r1', storeNumber: '00123' })], [cand({ uirId: 'u1', storeNumber: '123' })], none)
    expect(r.matched).toEqual([{ responseId: 'r1', uirId: 'u1' }])
  })

  it('compares types ignoring case and doubled spaces', () => {
    const r = matchHandFiled(
      [row({ responseId: 'r1', mcdoType: 'Lost  Item' })],
      [cand({ uirId: 'u1', mcdoType: 'lost item' })],
      none,
    )
    expect(r.matched).toHaveLength(1)
  })

  it('counts a repeated response id once', () => {
    const r = matchHandFiled([row({ responseId: 'r1' }), row({ responseId: 'r1' })], [cand({ uirId: 'u1' })], none)
    expect(r.matched).toEqual([{ responseId: 'r1', uirId: 'u1' }])
  })
})
