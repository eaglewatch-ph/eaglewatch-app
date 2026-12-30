import { describe, expect, it } from 'vitest'
import {
  sortSites, initialSelection, chipCounts, chipOf, evidenceText, summarize, needsHours, windowErrorOf,
  askSaTargets, askSaButtonLabel, askSaConfirmText, askSaResultText,
  partitionAskSaTargets, askSaAlreadyAskedText, distinctStores,
  type ModelSite, type SiteWindow,
} from '../backfill-dialog-model'
import type { ShiftConfidence, Tier } from '../evidence-strength'
import type { BackfillSuggestion } from '../load-dq-fix-context'

const conf = (o: Partial<ShiftConfidence> = {}): ShiftConfidence => ({
  starts: 48, startShare: 0.81, ends: 0, endShare: null, lastDate: '2026-10-08', endBasis: 'rate', tier: 'strong', lateShare: 0, weekendStartHour: null, ...o,
})

function site(detId: string, store: string, strength: Tier | null, missing = { day: true, night: false }): ModelSite {
  if (strength === null) return { detId, store }
  const suggestion: BackfillSuggestion = {
    detId, missing, day: missing.day ? { start: '09:00', end: '21:00' } : null, night: missing.night ? { start: '21:00', end: '09:00' } : null,
    evidence: {}, strength,
  }
  return { detId, store, suggestion }
}

const W = (dsStart = '', dsEnd = '', nsStart = '', nsEnd = ''): SiteWindow => ({ dsStart, dsEnd, nsStart, nsEnd })

describe('sortSites', () => {
  it('orders strong, some, mixed, few, none; ties by store name; legacy last in input order', () => {
    const sites = [
      site('l2', 'Zeta legacy', null), site('n', 'Alpha', 'none'), site('s2', 'Bravo', 'strong'), site('f', 'Alpha', 'few'),
      site('l1', 'Alpha legacy', null), site('m', 'Alpha', 'mixed'), site('so', 'Alpha', 'some'), site('s1', 'Alpha', 'strong'),
    ]
    expect(sortSites(sites).map((s) => s.detId)).toEqual(['s1', 's2', 'so', 'm', 'f', 'n', 'l2', 'l1'])
  })
  it('does not mutate its input', () => {
    const sites = [site('a', 'B', 'none'), site('b', 'A', 'strong')]
    sortSites(sites)
    expect(sites.map((s) => s.detId)).toEqual(['a', 'b'])
  })
})

describe('initialSelection / chips', () => {
  const sites = [
    site('st', 'A', 'strong'), site('so', 'B', 'some'), site('mx', 'C', 'mixed'), site('fw', 'D', 'few'), site('no', 'E', 'none'), site('lg', 'F', null),
  ]
  it('pre-ticks strong + some, and every legacy site', () => {
    expect([...initialSelection(sites)].sort()).toEqual(['lg', 'so', 'st'])
  })
  it('chipOf: strong+some → strong; mixed/few/none → needs; legacy → null', () => {
    expect(sites.map(chipOf)).toEqual(['strong', 'strong', 'needs', 'needs', 'needs', null])
  })
  it('chipCounts', () => {
    expect(chipCounts(sites)).toEqual({ all: 6, strong: 2, needs: 3 })
  })
})

describe('evidenceText', () => {
  const win = { start: '09:00', end: '21:00' }
  it('strong rate', () => {
    expect(evidenceText(conf(), 'day', win)).toBe('48 sound-offs · 81% fit a 09:00 start · ends start + 12 h (authorized)')
  })
  it('clock_out', () => {
    const c = conf({ starts: 20, startShare: 0.9, ends: 15, endShare: 0.8, endBasis: 'clock_out' })
    expect(evidenceText(c, 'day', win)).toBe('20 sound-offs · 90% fit a 09:00 start · ends 21:00 (usual clock-out, 12 of 15)')
  })
  it('min_rate and fallback', () => {
    expect(evidenceText(conf({ endBasis: 'min_rate' }), 'day', { start: '09:00', end: '17:00' }))
      .toBe('48 sound-offs · 81% fit a 09:00 start · ends start + 8 h (shortest authorized rate)')
    expect(evidenceText(conf({ endBasis: 'fallback' }), 'day', win))
      .toBe('48 sound-offs · 81% fit a 09:00 start · ends start + 12 h (no authorized rate)')
  })
  it('mixed by share', () => {
    expect(evidenceText(conf({ starts: 20, startShare: 0.41, tier: 'mixed' }), 'day', win)).toBe('Start times vary (41% fit a 09:00 start)')
  })
  it('few', () => {
    expect(evidenceText(conf({ starts: 3, startShare: 1, tier: 'few' }), 'day', win)).toBe('3 sound-offs · start 09:00')
  })
  it('sound-offs with no sign-in time (no window to show)', () => {
    expect(evidenceText(conf({ starts: 15, startShare: 0, lateShare: null, tier: 'mixed' }), 'day', null))
      .toBe('15 sound-offs without a sign-in time — enter hours')
    expect(evidenceText(conf({ starts: 1, startShare: 0, lateShare: null, tier: 'few' }), 'day', null))
      .toBe('1 sound-off without a sign-in time — enter hours')
  })
  // The % is of timed sign-ins only: beside the full sound-off count it would claim more than was measured.
  it('says how many sign-in times the fit % covers when some sound-offs carry none', () => {
    expect(evidenceText(conf({ timedStarts: 40 }), 'day', win))
      .toBe('48 sound-offs · 81% of 40 sign-in times fit a 09:00 start · ends start + 12 h (authorized)')
    expect(evidenceText(conf({ starts: 7, timedStarts: 3, startShare: 1, tier: 'few' }), 'day', win)).toBe('7 sound-offs · 3 sign-in times · start 09:00')
  })
  it('none', () => {
    expect(evidenceText(conf({ starts: 0, startShare: null, tier: 'none' }), 'night', null)).toBe('No sound-offs in 45 days — enter hours')
  })
  it('warns about late marks and a different weekend hour, which the suggested time alone would hide', () => {
    expect(evidenceText(conf({ lateShare: 0.14, weekendStartHour: 10 }), 'day', win))
      .toBe('48 sound-offs · 81% fit a 09:00 start · ends start + 12 h (authorized) · would mark 14% of recent starts late · weekends usually start 10:00')
    expect(evidenceText(conf({ starts: 20, startShare: 0.41, lateShare: 0.5, tier: 'mixed' }), 'day', win))
      .toBe('Start times vary (41% fit a 09:00 start) · would mark 50% of recent starts late')
    expect(evidenceText(conf({ lateShare: 0.004 }), 'day', win)).not.toContain('late')
  })
})

describe('summarize', () => {
  const both = { day: true, night: true }
  it('counts untouched, edited and blank-prefill-typed rows', () => {
    const sites = [site('a', 'A', 'strong'), site('b', 'B', 'strong'), site('c', 'C', 'none')]
    const initial = { a: W('09:00', '21:00'), b: W('09:00', '21:00'), c: W() }
    const windows = { a: W('09:00', '21:00'), b: W('10:00', '21:00'), c: W('08:00', '20:00') }
    expect(summarize(sites, windows, initial, true)).toEqual({ total: 3, asSuggested: 1, edited: 2, dayOnlyFills: 0, nightOnlyFills: 0 })
  })
  it('counts a both-missing site with only its day pair as a day-only fill', () => {
    const s = [site('m', 'M', 'mixed', both)]
    const initial = { m: W() }
    expect(summarize(s, { m: W('09:00', '21:00') }, initial, false)).toMatchObject({ dayOnlyFills: 1, nightOnlyFills: 0 })
  })
  it('counts a both-missing site with only its night pair as a night-only fill', () => {
    const s = [site('m', 'M', 'mixed', both)]
    expect(summarize(s, { m: W('', '', '21:00', '09:00') }, { m: W() }, false)).toMatchObject({ dayOnlyFills: 0, nightOnlyFills: 1 })
  })
  it('a half-typed pair does not count as filled; a full pair of both shifts is no partial', () => {
    const s = [site('m', 'M', 'mixed', both), site('n', 'N', 'mixed', both)]
    const windows = { m: W('09:00', '', '21:00', '09:00'), n: W('09:00', '21:00', '21:00', '09:00') }
    expect(summarize(s, windows, { m: W(), n: W() }, false)).toMatchObject({ dayOnlyFills: 0, nightOnlyFills: 1 })
  })
  it('one of each → both counters 1; day-only clients never report partials', () => {
    const s = [site('d', 'D', 'mixed', both), site('n', 'N', 'mixed', both)]
    const windows = { d: W('09:00', '21:00'), n: W('', '', '21:00', '09:00') }
    expect(summarize(s, windows, { d: W(), n: W() }, false)).toMatchObject({ dayOnlyFills: 1, nightOnlyFills: 1 })
    expect(summarize(s, windows, { d: W(), n: W() }, true)).toMatchObject({ dayOnlyFills: 0, nightOnlyFills: 0 })
  })
  it('a single-missing-shift site is never a partial fill', () => {
    const s = [site('d', 'D', 'strong', { day: true, night: false })]
    expect(summarize(s, { d: W('09:00', '21:00') }, { d: W('09:00', '21:00') }, false)).toMatchObject({ dayOnlyFills: 0, nightOnlyFills: 0 })
  })
})

describe('needsHours', () => {
  it('is true only when no missing pair is complete', () => {
    const s = site('m', 'M', 'none', { day: true, night: true })
    expect(needsHours(s, W(), false)).toBe(true)
    expect(needsHours(s, W('09:00', ''), false)).toBe(true)
    expect(needsHours(s, W('09:00', '21:00'), false)).toBe(false)
    expect(needsHours(s, W('', '', '21:00', '09:00'), false)).toBe(false)
    expect(needsHours(s, W('', '', '21:00', '09:00'), true)).toBe(true) // night ignored on a day-only client
  })

  // #3005: a ticked row over the 12 h cap used to pass the gate and fail the whole batch server-side.
  it('flags a window over 12 h or start = end, so Apply is blocked for that row', () => {
    const s = site('m', 'M', 'none', { day: true, night: true })
    expect(needsHours(s, W('06:00', '20:00'), false)).toBe(true)
    // #3005: the row says which shift breaks the limit instead of "needs hours".
    expect(windowErrorOf(s, W('06:00', '20:00'), false)).toBe('Day: A shift can be at most 12 hours')
    expect(windowErrorOf(s, W('09:00', '21:00', '18:00', '07:00'), false)).toBe('Night: A shift can be at most 12 hours')
    expect(windowErrorOf(s, W('09:00', '21:00', '21:00', '09:00'), false)).toBeNull()
    expect(needsHours(s, W('09:00', '09:00'), false)).toBe(true)
    expect(needsHours(s, W('09:00', '21:00', '18:00', '07:00'), false)).toBe(true) // NS 13 h
    expect(needsHours(s, W('09:00', '21:00', '21:00', '09:00'), false)).toBe(false)
    expect(needsHours(s, W('09:00', '21:00', '18:00', '07:00'), true)).toBe(false) // NS ignored on a day-only client
  })
})

describe('askSaTargets', () => {
  const withEvidence = (detId: string, missing: { day: boolean; night: boolean }, starts: { day?: number; night?: number }): ModelSite => ({
    detId, store: detId,
    suggestion: {
      detId, missing, day: null, night: null, strength: 'none',
      evidence: {
        ...(starts.day === undefined ? {} : { day: conf({ starts: starts.day }) }),
        ...(starts.night === undefined ? {} : { night: conf({ starts: starts.night }) }),
      },
    },
  })
  it('lists a missing day shift with zero sound-offs', () => {
    expect(askSaTargets([withEvidence('a', { day: true, night: false }, { day: 0 })], false)).toEqual([{ detId: 'a', shift: 'day' }])
  })
  it('lists both shifts of a site missing both with zero evidence (day first)', () => {
    expect(askSaTargets([withEvidence('a', { day: true, night: true }, { day: 0, night: 0 })], false))
      .toEqual([{ detId: 'a', shift: 'day' }, { detId: 'a', shift: 'night' }])
  })
  it('never lists night on a day-only client', () => {
    expect(askSaTargets([withEvidence('a', { day: false, night: true }, { night: 0 })], true)).toEqual([])
    expect(askSaTargets([withEvidence('a', { day: true, night: true }, { day: 0, night: 0 })], true)).toEqual([{ detId: 'a', shift: 'day' }])
  })
  it('skips a shift that has sound-offs, is not missing, or has no evidence entry (never read as zero)', () => {
    expect(askSaTargets([withEvidence('a', { day: true, night: false }, { day: 4 })], false)).toEqual([])
    expect(askSaTargets([withEvidence('a', { day: false, night: true }, { day: 0 })], false)).toEqual([])
    expect(askSaTargets([withEvidence('a', { day: true, night: false }, {})], false)).toEqual([])
  })
  it('skips a site with no suggestion', () => {
    expect(askSaTargets([{ detId: 'a', store: 'A' }], false)).toEqual([])
  })

  describe('pairs already asked this week', () => {
    const asked = (site: ModelSite, a: { day: boolean; night: boolean }): ModelSite => ({ ...site, suggestion: { ...site.suggestion!, asked: a } })
    const both = (detId: string) => withEvidence(detId, { day: true, night: true }, { day: 0, night: 0 })
    it('leaves an asked pair out of the targets and reports it separately', () => {
      const sites = [asked(both('a'), { day: true, night: false }), both('b')]
      expect(askSaTargets(sites, false)).toEqual([{ detId: 'a', shift: 'night' }, { detId: 'b', shift: 'day' }, { detId: 'b', shift: 'night' }])
      expect(partitionAskSaTargets(sites, false).alreadyAsked).toEqual([{ detId: 'a', shift: 'day' }])
    })
    it('a store asked on both shifts has no targets left and counts as ONE already-asked store', () => {
      const p = partitionAskSaTargets([asked(both('a'), { day: true, night: true })], false)
      expect(p.targets).toEqual([])
      expect(distinctStores(p.alreadyAsked)).toBe(1)
    })
    it('an asked night shift on a day-only client is neither offered nor counted', () => {
      const p = partitionAskSaTargets([asked(both('a'), { day: false, night: true })], true)
      expect(p).toEqual({ targets: [{ detId: 'a', shift: 'day' }], alreadyAsked: [] })
    })
    it('a pair that would not be offered anyway (has sound-offs) is not counted as already asked', () => {
      const p = partitionAskSaTargets([asked(withEvidence('a', { day: true, night: false }, { day: 4 }), { day: true, night: false })], false)
      expect(p).toEqual({ targets: [], alreadyAsked: [] })
    })
    it('note text: empty at 0, "N already asked this week" otherwise', () => {
      expect(askSaAlreadyAskedText(0)).toBe('')
      expect(askSaAlreadyAskedText(1)).toBe('1 already asked this week')
      expect(askSaAlreadyAskedText(12)).toBe('12 already asked this week')
    })
  })
})

describe('askSaButtonLabel / askSaConfirmText', () => {
  it('counts distinct stores and singularises one', () => {
    expect(askSaButtonLabel(3)).toBe('Ask SAs about 3 stores with no sound-offs')
    expect(askSaButtonLabel(1)).toBe('Ask SAs about 1 store with no sound-offs')
    expect(askSaConfirmText(4)).toBe('Ask the SAs of 4 stores? Each SA gets one message listing their stores.')
    expect(askSaConfirmText(4, false)).toBe('Ask the SAs of 4 stores? Each SA gets one message listing their stores.')
    expect(askSaConfirmText(1)).toBe('Ask the SAs of this store? Each SA gets one message.')
  })
  it('says so when only the first batch is asked', () => {
    expect(askSaConfirmText(100, true)).toBe('Ask the SAs of 100 stores? Each SA gets one message listing their stores. Asking the first 100 stores; press again for the rest.')
    expect(askSaConfirmText(1, true)).toBe('Ask the SAs of this store? Each SA gets one message. Asking the first 1 store; press again for the rest.')
  })
})

describe('askSaResultText', () => {
  const empty: Record<'already_sent' | 'no_login' | 'other' | 'not_started', string[]> = { already_sent: [], no_login: [], other: [], not_started: [] }
  const res = (o: Partial<{ sent: string[]; buckets: Partial<typeof empty> }>) => ({
    ok: true as const,
    sent: (o.sent ?? []).map((store) => ({ detId: store, store, shifts: ['day' as const] })),
    skipped: [],
    buckets: { ...empty, ...o.buckets },
  })
  it('y = 0: no parenthesis, no skipped count', () => {
    expect(askSaResultText(res({ sent: ['A', 'B'] }))).toBe('Sent to SAs of 2 stores')
  })
  // #1449: "Sent to SAs of 1 store · 1 skipped (other: Alpha)" read as the whole store skipped, with no hint which shift failed.
  it('prints a partly-sent store entry (already carrying its shift and reason) once, counted as sent', () => {
    const r = {
      ok: true as const,
      sent: [{ detId: 'a', store: 'Alpha', shifts: ['day' as const], shiftReasons: { night: 'error' as const } }],
      skipped: [],
      buckets: { ...empty, other: ['Alpha (night: failed)'] },
    }
    expect(askSaResultText(r)).toBe('Sent to SAs of 1 store · 1 skipped (other: Alpha (night: failed))')
  })
  it('names the two verbatim buckets and omits an empty one', () => {
    expect(askSaResultText(res({ sent: ['A', 'B'], buckets: { already_sent: ['Store A'], no_login: ['Store B'] } })))
      .toBe('Sent to SAs of 2 stores · 2 skipped (already asked this week: Store A; no SA login: Store B)')
    expect(askSaResultText(res({ sent: ['A'], buckets: { no_login: ['Store B', 'Store C'] } })))
      .toBe('Sent to SAs of 1 store · 2 skipped (no SA login: Store B, Store C)')
  })
  it('every bucket non-empty: Y is the number of stores named, in a fixed order', () => {
    expect(askSaResultText(res({
      sent: ['A'],
      buckets: { already_sent: ['S1', 'S2'], no_login: ['S3'], other: ['S4'], not_started: ['S5', 'S6'] },
    }))).toBe(
      'Sent to SAs of 1 store · 6 skipped (already asked this week: S1, S2; no SA login: S3; other: S4; '
      + 'not asked yet — ran out of time, press again: S5, S6)',
    )
  })
  it('Y comes from the buckets, not from skipped.length (a partly-sent store is in sent AND not_started)', () => {
    const r = { ...res({ sent: ['Half', 'Whole'], buckets: { not_started: ['Half'] } }) }
    // skipped is empty: the partly-sent store is not in skipped, yet it is named in not_started.
    expect(r.skipped.length).toBe(0)
    expect(askSaResultText(r)).toBe('Sent to SAs of 2 stores · 1 skipped (not asked yet — ran out of time, press again: Half)')
  })
  it('lists at most 10 names per bucket then "and N more"; the counts still cover every store', () => {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `S${i + 1}`)
    expect(askSaResultText(res({ sent: ['A'], buckets: { no_login: names(10), already_sent: names(13) } }))).toBe(
      'Sent to SAs of 1 store · 23 skipped (already asked this week: S1, S2, S3, S4, S5, S6, S7, S8, S9, S10 and 3 more; '
      + 'no SA login: S1, S2, S3, S4, S5, S6, S7, S8, S9, S10)',
    )
  })
  it('nothing sent but everything skipped still reads as a result', () => {
    expect(askSaResultText(res({ buckets: { already_sent: ['S1'] } })))
      .toBe('Sent to SAs of 0 stores · 1 skipped (already asked this week: S1)')
  })
})
