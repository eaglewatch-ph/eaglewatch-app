// lib/store-shifts/__tests__/ask-sa-eligibility.test.ts
import { describe, expect, it } from 'vitest'
import type { DqItem } from '../manpower-rollup'
import type { BackfillSuggestion } from '../load-dq-fix-context'
import {
  ASK_SA_CAP, ASK_SA_CONCURRENCY, ASK_SA_TIME_BUDGET_MS, askSaBuckets, dedupeAskSaTargets, eligibleAskSaTargets, runBounded,
  type AskSaSkipReason,
} from '../ask-sa-eligibility'

const dq = (detId: string, shift: 'day' | 'night', kind: DqItem['kind'] = 'idof_no_window'): DqItem =>
  ({ detId, store: `Store ${detId}`, region: 'R1', shift, kind, detail: '', saRefs: [] })
const bf = (detId: string, o: { day?: number | null; night?: number | null } = {}): BackfillSuggestion => {
  const conf = (starts: number) => ({ starts, startShare: null, ends: 0, endShare: null, lastDate: null, endBasis: 'fallback', tier: 'none' }) as never
  return {
    detId,
    missing: { day: o.day !== undefined && o.day !== null, night: o.night !== undefined && o.night !== null },
    day: null, night: null,
    evidence: {
      ...(o.day != null ? { day: conf(o.day) } : {}),
      ...(o.night != null ? { night: conf(o.night) } : {}),
    },
    strength: 'none',
  }
}

describe('constants', () => {
  it('caps one call at 100 targets', () => expect(ASK_SA_CAP).toBe(100))
  it('runs 4 at a time within a 45 s budget (page maxDuration is 60 s)', () => {
    expect(ASK_SA_CONCURRENCY).toBe(4)
    expect(ASK_SA_TIME_BUDGET_MS).toBe(45_000)
  })
})

describe('dedupeAskSaTargets', () => {
  it('collapses duplicates on store + shift, keeping first-seen order', () => {
    expect(dedupeAskSaTargets([
      { detId: 'a', shift: 'day' }, { detId: 'b', shift: 'day' }, { detId: 'a', shift: 'day' }, { detId: 'a', shift: 'night' },
    ])).toEqual([{ detId: 'a', shift: 'day' }, { detId: 'b', shift: 'day' }, { detId: 'a', shift: 'night' }])
  })
})

describe('eligibleAskSaTargets', () => {
  it('eligible only with an idof_no_window item, a still-missing window and zero sound-off starts', () => {
    const out = eligibleAskSaTargets(
      [{ detId: 'a', shift: 'day' }, { detId: 'b', shift: 'day' }, { detId: 'c', shift: 'day' }, { detId: 'd', shift: 'day' }],
      [dq('a', 'day'), dq('b', 'day'), dq('c', 'day')],
      { a: bf('a', { day: 0 }), b: bf('b', { day: 3 }), c: bf('c', {}) /* window filled meanwhile */ },
    )
    expect(out.eligible).toEqual([{ detId: 'a', shift: 'day' }])
    expect(out.notEligible).toEqual([
      { detId: 'b', shift: 'day' }, // has evidence (3 starts)
      { detId: 'c', shift: 'day' }, // no longer missing
      { detId: 'd', shift: 'day' }, // no DQ item at all
    ])
  })

  it('judges each shift separately', () => {
    const out = eligibleAskSaTargets(
      [{ detId: 'a', shift: 'day' }, { detId: 'a', shift: 'night' }],
      [dq('a', 'day'), dq('a', 'night')],
      { a: bf('a', { day: 0, night: 5 }) },
    )
    expect(out.eligible).toEqual([{ detId: 'a', shift: 'day' }])
    expect(out.notEligible).toEqual([{ detId: 'a', shift: 'night' }])
  })

  it('a DQ item of another kind, or for the other shift, does not qualify', () => {
    const out = eligibleAskSaTargets(
      [{ detId: 'a', shift: 'day' }, { detId: 'b', shift: 'night' }],
      [dq('a', 'day', 'hours_drift'), dq('b', 'day')],
      { a: bf('a', { day: 0 }), b: bf('b', { night: 0 }) },
    )
    expect(out.eligible).toEqual([])
    expect(out.notEligible).toHaveLength(2)
  })

  it('missing evidence for a missing shift is not eligible (never assume zero)', () => {
    const b = bf('a', { day: 0 }); b.evidence = {}
    expect(eligibleAskSaTargets([{ detId: 'a', shift: 'day' }], [dq('a', 'day')], { a: b }).eligible).toEqual([])
  })

  it('duplicates collapse', () => {
    const out = eligibleAskSaTargets(
      [{ detId: 'a', shift: 'day' }, { detId: 'a', shift: 'day' }, { detId: 'z', shift: 'day' }, { detId: 'z', shift: 'day' }],
      [dq('a', 'day')], { a: bf('a', { day: 0 }) },
    )
    expect(out.eligible).toEqual([{ detId: 'a', shift: 'day' }])
    expect(out.notEligible).toEqual([{ detId: 'z', shift: 'day' }])
  })
})

describe('askSaBuckets (distinct stores)', () => {
  const o = (detId: string, store: string, shift: 'day' | 'night', reason: AskSaSkipReason | null) => ({ detId, store, shift, reason })
  it('a store with a day AND a night send counts once as sent, and is not also listed as skipped', () => {
    const r = askSaBuckets([
      o('a', 'Alpha', 'day', null), o('a', 'Alpha', 'night', null), o('b', 'Beta', 'day', null), o('b', 'Beta', 'night', 'already_sent'),
    ])
    expect(r.sent.map((s) => s.detId)).toEqual(['a', 'b'])
    expect(r.sent[0].shifts).toEqual(['day', 'night'])
    expect(r.skipped).toEqual([])
  })
  it('a store skipped on both shifts appears once, in one bucket', () => {
    const r = askSaBuckets([o('a', 'Alpha', 'day', 'already_sent'), o('a', 'Alpha', 'night', 'already_sent'), o('b', 'Beta', 'day', 'no_login'), o('c', 'Gamma', 'day', 'no_sa')])
    expect(r.sent).toEqual([])
    expect(r.skipped.map((s) => [s.detId, s.bucket])).toEqual([['a', 'already_sent'], ['b', 'no_login'], ['c', 'no_login']])
    expect(r.buckets).toEqual({ already_sent: ['Alpha'], no_login: ['Beta', 'Gamma'], other: [], not_started: [] })
  })
  it('error / opted_out / disabled / not_eligible go to other; an error outranks already_sent', () => {
    const r = askSaBuckets([
      o('a', 'Alpha', 'day', 'opted_out'), o('b', 'Beta', 'day', 'disabled'), o('c', 'Gamma', 'day', 'not_eligible'),
      o('d', 'Delta', 'day', 'already_sent'), o('d', 'Delta', 'night', 'error'),
    ])
    expect(r.buckets).toEqual({ already_sent: [], no_login: [], other: ['Alpha', 'Beta', 'Gamma', 'Delta'], not_started: [] })
  })
})

describe('askSaBuckets: per-shift reasons survive the store-level fold', () => {
  const o = (detId: string, store: string, shift: 'day' | 'night', reason: AskSaSkipReason | null) => ({ detId, store, shift, reason })
  it('day not_eligible + night error: one skipped store (display reason unchanged) that still carries each shift\'s own reason', () => {
    const r = askSaBuckets([o('a', 'Alpha', 'day', 'not_eligible'), o('a', 'Alpha', 'night', 'error')])
    expect(r.skipped).toHaveLength(1)
    expect(r.skipped[0]).toMatchObject({ reason: 'not_eligible', bucket: 'other', shifts: ['day', 'night'] })
    expect(r.skipped[0].shiftReasons).toEqual({ day: 'not_eligible', night: 'error' })
    expect(r.buckets.other).toEqual(['Alpha'])
  })
  it('a partly-sent store carries the reason of its unsent shift; a fully-sent one carries none', () => {
    const r = askSaBuckets([o('a', 'Alpha', 'day', null), o('a', 'Alpha', 'night', 'error'), o('b', 'Beta', 'day', null)])
    expect(r.sent[0].shiftReasons).toEqual({ night: 'error' })
    expect(r.sent[1].shiftReasons).toBeUndefined()
  })
})

describe('askSaBuckets: not_started', () => {
  const o = (detId: string, store: string, shift: 'day' | 'night', reason: AskSaSkipReason | null) => ({ detId, store, shift, reason })
  it('a never-attempted store gets its own bucket (not other), once even with two shifts', () => {
    const r = askSaBuckets([o('a', 'Alpha', 'day', 'not_started'), o('a', 'Alpha', 'night', 'not_started'), o('b', 'Beta', 'day', 'error')])
    expect(r.buckets).toEqual({ already_sent: [], no_login: [], other: ['Beta'], not_started: ['Alpha'] })
    expect(r.skipped.map((x) => [x.detId, x.bucket])).toEqual([['a', 'not_started'], ['b', 'other']])
  })
  it('not_started outranks the other reasons of the same store (pressing again would still send)', () => {
    const r = askSaBuckets([o('a', 'Alpha', 'day', 'already_sent'), o('a', 'Alpha', 'night', 'not_started')])
    expect(r.buckets).toEqual({ already_sent: [], no_login: [], other: [], not_started: ['Alpha'] })
  })
  it('a store sent on one shift and not started on the other is sent, NOT in skipped, but listed under not_started', () => {
    const r = askSaBuckets([o('a', 'Alpha', 'day', null), o('a', 'Alpha', 'night', 'not_started')])
    expect(r.sent.map((x) => x.detId)).toEqual(['a'])
    expect(r.skipped).toEqual([])
    expect(r.buckets.not_started).toEqual(['Alpha'])
  })
})

describe('askSaBuckets: a partly-sent store', () => {
  const o = (detId: string, store: string, shift: 'day' | 'night', reason: AskSaSkipReason | null) => ({ detId, store, shift, reason })
  // #1449: day sent + night error rendered as a green "Sent to SAs of 1 store" with no mention of the failed night shift.
  it('names the store of a failed shift in its bucket while still counting the store once as sent', () => {
    const r = askSaBuckets([o('a', 'Alpha', 'day', null), o('a', 'Alpha', 'night', 'error')])
    expect(r.sent.map((x) => x.detId)).toEqual(['a'])
    expect(r.skipped).toEqual([])
    expect(r.buckets).toEqual({ already_sent: [], no_login: [], other: ['Alpha (night: failed)'], not_started: [] })
  })
  it('a missing SA login on the unsent shift is named; an already-asked sibling shift is not a warning', () => {
    const r = askSaBuckets([o('a', 'Alpha', 'day', null), o('a', 'Alpha', 'night', 'no_login'), o('b', 'Beta', 'day', null), o('b', 'Beta', 'night', 'already_sent')])
    expect(r.buckets).toEqual({ already_sent: [], no_login: ['Alpha (night: no SA login)'], other: [], not_started: [] })
  })
  // R2: formatting joined back by store NAME showed one store's failed shift on another with the same name.
  it('two stores sharing a name each show their own reason', () => {
    const r = askSaBuckets([
      o('a', 'Alpha', 'day', null), o('a', 'Alpha', 'night', 'error'),
      o('b', 'Alpha', 'day', 'not_eligible'), o('b', 'Alpha', 'night', 'not_eligible'),
    ])
    expect(r.buckets.other).toEqual(['Alpha (night: failed)', 'Alpha'])
    expect(r.sent.map((x) => x.detId)).toEqual(['a'])
    expect(r.skipped.map((x) => x.detId)).toEqual(['b'])
  })
  it('readable labels for every unsent reason', () => {
    const r = askSaBuckets([o('a', 'A', 'day', null), o('a', 'A', 'night', 'not_eligible'), o('b', 'B', 'day', null), o('b', 'B', 'night', 'no_sa'), o('c', 'C', 'day', null), o('c', 'C', 'night', 'opted_out')])
    expect(r.buckets.other).toEqual(['A (night: no longer eligible)', 'C (night: opted out)'])
    expect(r.buckets.no_login).toEqual(['B (night: no SA assigned)'])
  })
})

describe('runBounded', () => {
  /** A worker that stays "in flight" until the test releases it. */
  function gated() {
    const pending: { i: number; release: () => void }[] = []
    let inFlight = 0
    let peak = 0
    const started: number[] = []
    const worker = (_: string, i: number) => new Promise<number>((resolve) => {
      started.push(i); inFlight++; peak = Math.max(peak, inFlight)
      pending.push({ i, release: () => { inFlight--; resolve(i * 10) } })
    })
    const flush = () => new Promise((r) => setTimeout(r, 0))
    return { worker, pending, started, peak: () => peak, flush }
  }

  it('never has more than the bound in flight, starts each item once, and keeps result slots in item order', async () => {
    const g = gated()
    const items = Array.from({ length: 10 }, (_, i) => `t${i}`)
    const run = runBounded(items, g.worker, { concurrency: 4, now: () => 0, deadlineAt: 1000 })
    await g.flush()
    expect(g.started).toEqual([0, 1, 2, 3])
    // finish out of order: later items finish first
    while (g.pending.length) {
      const p = g.pending.pop()!
      p.release()
      await g.flush()
    }
    const out = await run
    expect(g.peak()).toBe(4)
    expect([...g.started].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(new Set(g.started).size).toBe(10)
    expect(out.map((r) => (r.started ? r.value : null))).toEqual(items.map((_, i) => i * 10))
  })

  it('once the deadline passes it starts nothing new, lets running items finish and marks the rest not started', async () => {
    let t = 0
    const g = gated()
    const items = Array.from({ length: 8 }, (_, i) => `t${i}`)
    const run = runBounded(items, g.worker, { concurrency: 4, now: () => t, deadlineAt: 100 })
    await g.flush()
    expect(g.started).toEqual([0, 1, 2, 3])
    t = 100 // the budget is spent while 0..3 are still running
    g.pending.splice(0).forEach((p) => p.release())
    const out = await run
    expect(g.started).toEqual([0, 1, 2, 3]) // nothing new started
    expect(out.map((r) => r.started)).toEqual([true, true, true, true, false, false, false, false])
  })

  it('an empty list resolves to an empty list', async () => {
    expect(await runBounded([], async () => 1, { concurrency: 4, now: () => 0, deadlineAt: 1 })).toEqual([])
  })
})
