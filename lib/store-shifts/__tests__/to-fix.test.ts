import { describe, it, expect } from 'vitest'
import { buildToFix, missingTimeSites, missingTimeStores, TO_FIX_STEPS, type ToFix } from '../to-fix'
import type { BackfillSuggestion } from '../load-dq-fix-context'
import type { Tier } from '../evidence-strength'
import type { DqItem } from '../manpower-rollup'

const mk = (detId: string, kind: DqItem['kind'], shift: DqItem['shift'] = 'day'): DqItem => ({
  detId, store: `Store ${detId}`, region: 'NCR', shift, kind, detail: 'x', saRefs: [],
})
const sg = (detId: string, strength: Tier, missing = { day: true, night: false }): BackfillSuggestion => ({
  detId, missing, day: null, night: null, evidence: {}, strength,
})
/** `step:detId[kind/shift,…]` per row, in display order. */
const rows = (t: ToFix) =>
  TO_FIX_STEPS.flatMap((s) => t.steps[s].map((r) => `${s}:${r.detId}[${r.items.map((i) => `${i.kind}/${i.shift}`).join(',')}]`))

describe('buildToFix', () => {
  it('a store missing day and night times is ONE row and one store', () => {
    const dq = [mk('a', 'idof_no_window', 'night'), mk('a', 'idof_no_window')]
    const out = buildToFix(dq, { a: sg('a', 'strong', { day: true, night: true }) }, false)
    expect(rows(out)).toEqual(['ready:a[idof_no_window/day,idof_no_window/night]'])
    expect(out.stores).toBe(1)
  })

  it('maps the evidence strength to the step: strong/some ready, mixed/few check, none ask', () => {
    const tiers: Tier[] = ['strong', 'some', 'mixed', 'few', 'none']
    const out = buildToFix(tiers.map((t) => mk(t, 'idof_no_window')), Object.fromEntries(tiers.map((t) => [t, sg(t, t)])), false)
    expect(out.steps.ready.map((r) => r.detId)).toEqual(['some', 'strong'])
    expect(out.steps.check.map((r) => r.detId)).toEqual(['few', 'mixed'])
    expect(out.steps.ask.map((r) => r.detId)).toEqual(['none'])
  })

  it('without loaded suggestions every missing-time store is in the plain "missing" step', () => {
    const out = buildToFix([mk('a', 'idof_no_window')], undefined, false)
    expect(rows(out)).toEqual(['missing:a[idof_no_window/day]'])
  })

  it('a store with nothing fillable (half-typed times) goes to "other", merged with its other problems', () => {
    const dq = [mk('a', 'idof_no_window'), mk('a', 'hours_drift', 'night')]
    const out = buildToFix(dq, { a: sg('a', 'none', { day: false, night: false }) }, false)
    expect(rows(out)).toEqual(['other:a[idof_no_window/day,hours_drift/night]'])
  })

  it('several problems of one store are one "other" row, counted once beside its fill row', () => {
    const dq = [mk('a', 'idof_no_window'), mk('a', 'hours_drift'), mk('a', 'nonstandard_hours'), mk('b', 'hours_drift')]
    const out = buildToFix(dq, { a: sg('a', 'strong') }, false)
    expect(rows(out)).toEqual(['ready:a[idof_no_window/day]', 'other:a[hours_drift/day,nonstandard_hours/day]', 'other:b[hours_drift/day]'])
    expect(out.stores).toBe(2)
  })

  it('day-only: the night post with no times is ONE "other" problem, never a fill row; the day times keep their own step', () => {
    const dq = [mk('a', 'idof_no_window'), mk('a', 'idof_no_window', 'night'), mk('a', 'night_idof_dayonly', 'night')]
    const out = buildToFix(dq, { a: sg('a', 'none') }, true)
    expect(rows(out)).toEqual(['ask:a[idof_no_window/day]', 'other:a[night_idof_dayonly/night]'])
    expect(out.stores).toBe(1)
    // a night-only store has no saved-time problem at all
    expect(missingTimeStores([mk('b', 'idof_no_window', 'night'), mk('a', 'idof_no_window')], true)).toBe(1)
  })

  it('orders every step by store name, not by how good the match is', () => {
    const dq = [mk('z', 'idof_no_window'), mk('b', 'idof_no_window')]
    const out = buildToFix(dq, { z: sg('z', 'strong'), b: sg('b', 'some') }, false)
    expect(out.steps.ready.map((r) => r.detId)).toEqual(['b', 'z'])
  })

  it('missingTimeSites lists each missing-time store once, with its suggestion', () => {
    const dq = [mk('a', 'idof_no_window'), mk('a', 'idof_no_window', 'night'), mk('c', 'hours_drift')]
    const a = sg('a', 'strong')
    expect(missingTimeSites(dq, { a })).toEqual([{ detId: 'a', store: 'Store a', region: 'NCR', suggestion: a }])
  })
})
