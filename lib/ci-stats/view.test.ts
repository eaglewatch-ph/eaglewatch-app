import { describe, it, expect } from 'vitest'
import { parseCiView, viewParams, breadcrumbs, cardCohort, CI_DRILL_KEYS } from './view'
import { parseCiStatsParams, serializeCiStatsParams, toRpcInput } from './params'
import { DEFAULT_TARGETS } from './types'
import { diffDaysPHT } from '@/lib/datetime/pht'

const TODAY = '2026-09-04'
describe('ci view', () => {
  it('accepts CI drill keys and rejects UIR-only ones', () => {
    const v = parseCiView('types|type=Robbery|guard=x|band=severe|owner=u1')!
    expect(v.drill.map((d) => d.key)).toEqual(['type', 'band', 'owner'])
    expect(CI_DRILL_KEYS).toContain('cctv')
    expect(CI_DRILL_KEYS).not.toContain('guard')
  })
  it('narrows the params per drill, including a criticality band and a CCTV state', () => {
    // Ruling 2 (AMENDMENTS): base built with by=month — the last-90-days default
    // range auto-groups by week, and the assertion below describes the monthly
    // bucketRange behaviour, so the base must pin `by` explicitly.
    const base = parseCiStatsParams(new URLSearchParams('by=month'), TODAY)
    const p = viewParams(base, { card: 'crit', drill: [{ key: 'band', value: 'severe' }, { key: 'cctv', value: 'outstanding' }, { key: 'stage', value: 'open' }, { key: 'bucket', value: '2026-08-01' }] }, TODAY)
    expect(p.crit).toEqual([9, 10])
    expect(p.cctv).toBe('outstanding')
    expect(p.stage).toEqual(['open'])
    expect(p.from).toBe('2026-08-01')
    expect(p.to).toBe('2026-08-31')
    expect(p.by).toBe('day')
  })
  // The case above is a COMPLETE interior month, which is why it passed while the
  // partial buckets at either end silently widened the window past what the user
  // selected — the drill showed days that were never in the bar that was clicked.
  // Same defect PR #1110 fixed on the UIR side; lib/ci-stats/view imports the same
  // bucketRange and had no clamp of its own.
  it('clamps a partial LEADING bucket to the selected range', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-09-03&to=2026-09-11&by=week'), TODAY)
    const p = viewParams(base, { card: 'period', drill: [{ key: 'bucket', value: '2026-08-31' }] }, TODAY)
    expect(p.from).toBe('2026-09-03')   // not 2026-08-31
    expect(p.to).toBe('2026-09-06')
  })

  it('clamps a partial TRAILING bucket to the selected range', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-05-01&to=2026-09-02&by=month'), TODAY)
    const p = viewParams(base, { card: 'period', drill: [{ key: 'bucket', value: '2026-09-01' }] }, TODAY)
    expect(p.from).toBe('2026-09-01')
    expect(p.to).toBe('2026-09-02')     // not 2026-09-30
  })

  it('leaves a bucket wholly inside the range untouched', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-05-01&to=2026-09-02&by=month'), TODAY)
    const p = viewParams(base, { card: 'period', drill: [{ key: 'bucket', value: '2026-07-01' }] }, TODAY)
    expect(p.from).toBe('2026-07-01'); expect(p.to).toBe('2026-07-31')
  })

  it('breadcrumbs start at All CIs and name the card', () => {
    const c = breadcrumbs({ card: 'types', drill: [{ key: 'type', value: 'Robbery' }] }, { by: 'month' })
    expect(c.map((x) => x.label)).toEqual(['All CIs', 'Incident types', 'Robbery'])
  })
})

// ---------------------------------------------------------------------------------
// The basis/date contract (lib/stats/basis.ts, owner ruling 2026-09-11). A drill
// inherits the COHORT of the card that was clicked, so every one of these asserts a
// different question from "did the drill narrow the filters".
describe('ci view — cardCohort', () => {
  it('leaves a cohort card on the page basis and window', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&basis=resolved'), TODAY)
    const p = cardCohort(base, 'period', TODAY)
    expect(p.basis).toBe('resolved')
    expect(p.from).toBe('2026-08-01')
    expect(p.to).toBe('2026-08-31')
  })

  it('pins a work card to its own action date even when the page is on the incident basis', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31'), TODAY)
    expect(base.basis).toBe('incident')
    expect(cardCohort(base, 'ttr', TODAY).basis).toBe('resolved')
    expect(cardCohort(base, 'bands', TODAY).basis).toBe('resolved')
    expect(cardCohort(base, 'by_resolver', TODAY).basis).toBe('resolved')
    expect(cardCohort(base, 'delivery', TODAY).basis).toBe('emailed')
    // ...and keeps the window, because a work card is still a period card.
    expect(cardCohort(base, 'ttr', TODAY).from).toBe('2026-08-01')
  })

  it('re-intersects the stage filter a narrowed basis cannot express', () => {
    // `emailed` basis only admits the emailed stage; carrying stage=['open'] through
    // would ask the RPC for rows it cannot return.
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&stage=open'), TODAY)
    expect(base.stage).toEqual(['open'])
    expect(cardCohort(base, 'delivery', TODAY).stage).toEqual(['emailed'])
  })

  it('drops the date window entirely for a stock card, and asks for the open pile', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&basis=resolved&stage=emailed&city=Makati&risk=red'), TODAY)
    for (const card of ['board', 'ages', 'owners']) {
      const p = cardCohort(base, card, TODAY)
      // The window has to be BOTH: wide enough that no open case can fall out of it, and
      // inside the range ci_stats will accept. `2000-01-01..2100-12-31` satisfied only the
      // first — 36,889 days against a 3,660-day ceiling — so the RPC raised and the panel
      // showed its error branch on every stock drill. Assert the ceiling, not the literal.
      expect(diffDaysPHT(p.from, p.to)).toBeLessThanOrEqual(3660)
      expect(diffDaysPHT(p.from, p.to)).toBeGreaterThan(3000)
      expect(p.to).toBe(TODAY)
      expect(p.basis).toBe('filed')
      expect(p.stage).toEqual(['open'])
      // Every NON-date filter survives — that is the half the reviewer said was not
      // defensible to drop.
      expect(p.city).toBe('Makati')
      expect(p.risk).toEqual(['red'])
    }
  })

  // cardCohort is only worth anything if viewParams actually starts from it. These two
  // assert the WIRING, not the helper -- deleting the seeding from viewParams has to go
  // red here, because every other test in this block calls cardCohort directly.
  it('is what viewParams starts from for a work card', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31'), TODAY)
    const p = viewParams(base, { card: 'ttr', drill: [{ key: 'band', value: 'severe' }] }, TODAY)
    expect(p.basis).toBe('resolved')
    expect(p.crit).toEqual([9, 10])
  })

  it('is what viewParams starts from for a stock card', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&city=Makati'), TODAY)
    const p = viewParams(base, { card: 'owners', drill: [{ key: 'owner', value: 'u1' }] }, TODAY)
    expect(diffDaysPHT(p.from, p.to)).toBeLessThanOrEqual(3660)
    expect(p.to).toBe(TODAY)
    expect(p.stage).toEqual(['open'])
    expect(p.owner).toBe('u1')
    expect(p.city).toBe('Makati')
  })

    it('sends a flow card drill to the basis the registry names, not to a series average', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31'), TODAY)
    expect(cardCohort(base, 'flow', TODAY).basis).toBe('filed')
    expect(cardCohort(base, 'lag', TODAY).basis).toBe('emailed')
  })

  it('pins the When cards to the incident date whatever the page basis is', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&basis=emailed'), TODAY)
    for (const card of ['calendar', 'hours', 'dow']) expect(cardCohort(base, card, TODAY).basis).toBe('incident')
  })
})

describe('ci view — the day drill', () => {
  it('selects exactly one day, whatever the page is grouped by', () => {
    // The defect: interpreted through `base.by`, one click on 14 Aug selected all of
    // August. `day` is its own key precisely so `by` cannot reach it.
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&by=month'), TODAY)
    const p = viewParams(base, { card: 'calendar', drill: [{ key: 'day', value: '2026-08-14' }] }, TODAY)
    expect(p.from).toBe('2026-08-14')
    expect(p.to).toBe('2026-08-14')
    expect(p.by).toBe('day')
  })

  it('keeps the incident cohort when the page is on a non-incident basis', () => {
    // The reviewer's point: on a non-incident basis a day drill also needs the
    // incident-day cohort, or it silently swaps which rows it is about. The When cards
    // being incident-pinned is what supplies it.
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&by=month&basis=resolved'), TODAY)
    const p = viewParams(base, { card: 'calendar', drill: [{ key: 'day', value: '2026-08-14' }] }, TODAY)
    expect(p.basis).toBe('incident')
    expect(p.from).toBe('2026-08-14')
  })

  it('is a recognised drill key and reads as a date in the trail', () => {
    expect(CI_DRILL_KEYS).toContain('day')
    const crumbs = breadcrumbs({ card: 'calendar', drill: [{ key: 'day', value: '2026-08-14' }] }, { by: 'month' })
    expect(crumbs[crumbs.length - 1].label).toBe('August 14, 2026')
  })

  it('composes with a later drill without widening back out', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&by=month'), TODAY)
    const p = viewParams(base, { card: 'calendar', drill: [{ key: 'day', value: '2026-08-14' }, { key: 'det', value: 'd1' }] }, TODAY)
    expect(p.from).toBe('2026-08-14')
    expect(p.to).toBe('2026-08-14')
    expect(p.det).toBe('d1')
  })
})

// ---------------------------------------------------------------------------------
// A bucket drill may follow a bucket drill — the flow, period, cctv_period and effort
// lists are all unguarded — so the second one must read `p.by`, which the first already
// set to 'day', and not `base.by`. The twin of the UIR fix in #1125.
describe('ci view — a repeated bucket drill narrows', () => {
  it('by month: the second click picks the DAY, it is not a no-op', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-01-01&to=2026-09-14&by=month'), '2026-09-14')
    const one = viewParams(base, { card: 'flow', drill: [{ key: 'bucket', value: '2026-08-01' }] }, TODAY)
    expect([one.from, one.to]).toEqual(['2026-08-01', '2026-08-31'])
    const two = viewParams(base, { card: 'flow', drill: [{ key: 'bucket', value: '2026-08-01' }, { key: 'bucket', value: '2026-08-17' }] }, TODAY)
    // Measured before the fix: 2026-08-01..2026-08-31 — the breadcrumb grew and the
    // cohort never moved.
    expect([two.from, two.to]).toEqual(['2026-08-17', '2026-08-17'])
  })

  it('by week: the second click picks the day, not the seven days AFTER it', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-09-14&by=week'), '2026-09-14')
    const two = viewParams(base, { card: 'flow', drill: [{ key: 'bucket', value: '2026-08-17' }, { key: 'bucket', value: '2026-08-19' }] }, TODAY)
    // Measured before the fix: 2026-08-19..2026-08-23.
    expect([two.from, two.to]).toEqual(['2026-08-19', '2026-08-19'])
  })

  it('a single bucket drill is unchanged', () => {
    const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-09-14&by=week'), '2026-09-14')
    const one = viewParams(base, { card: 'flow', drill: [{ key: 'bucket', value: '2026-08-17' }] }, TODAY)
    expect([one.from, one.to]).toEqual(['2026-08-17', '2026-08-23'])
  })
})

describe('ci view — the flow card drills PER BAR', () => {
  // The card draws three series on three different dates (lib/ci-stats/basis.ts). Until
  // the `seriesDrill` declaration landed, only the inflow had rows behind it: `resolved`
  // and `open at end` were numbers with nothing under them. Measured on prod over
  // 2026-06-16..09-14 by week, 14 buckets, the params each arm below produces return
  // exactly what the bar counts — all 42 numbers equal.
  const base = parseCiStatsParams(new URLSearchParams('from=2026-06-16&to=2026-09-14&by=week'), '2026-09-14')

  it('drills New on the FILED date, clamped to the bucket', () => {
    const p = viewParams(base, { card: 'flow', drill: [{ key: 'bar', value: 'new' }, { key: 'bucket', value: '2026-08-17' }] }, TODAY)
    expect(p.basis).toBe('filed')
    expect([p.from, p.to]).toEqual(['2026-08-17', '2026-08-23'])
    expect(p.openAsOf).toBeNull()
  })

  it('drills Resolved on the RESOLVED date — the bar the card was reported for', () => {
    const p = viewParams(base, { card: 'flow', drill: [{ key: 'bar', value: 'resolved' }, { key: 'bucket', value: '2026-08-17' }] }, TODAY)
    expect(p.basis).toBe('resolved')
    // A resolved-basis cohort cannot express an open case; carrying `open` through would
    // ask the RPC for rows it has no date for.
    expect(p.stage).toEqual(['resolved', 'emailed'])
    expect([p.from, p.to]).toEqual(['2026-08-17', '2026-08-23'])
    expect(p.openAsOf).toBeNull()
  })

  it('drills Open at end as a LEVEL at the boundary, not as a window', () => {
    const p = viewParams(base, { card: 'flow', drill: [{ key: 'bar', value: 'open' }, { key: 'bucket', value: '2026-08-17' }] }, TODAY)
    // The bucket must NOT have narrowed the range — "open at the end of this week" is a
    // count over the whole pile, and narrowing to the week would have asked which cases
    // were FILED in it, a completely different and much smaller set.
    expect([p.from, p.to]).not.toEqual(['2026-08-17', '2026-08-23'])
    expect(p.to).toBe(base.to)
    // The boundary is bucket + one interval, exactly what ci_stats' own lateral uses:
    // the Monday after the week that was clicked.
    expect(p.openAsOf).toBe('2026-08-24')
    // Every stage, not just `open`: `stage` is the stage a case is in NOW, and a case
    // open at that boundary may well have been resolved since — it is one the bar counted.
    expect(p.stage).toEqual(['open', 'resolved', 'emailed'])
    expect(p.basis).toBe('filed')
    // The coarsest grouping: nothing renders this cohort's period series, and at 'day'
    // over a ten-year window ci_stats would build 3,651 buckets for a list no one sees.
    expect(p.by).toBe('month')
    // Unbounded in practice, but inside the 3,660-day ceiling ci_stats enforces — a
    // literal 2000-01-01 raised `date range too wide` and killed every stock drill (#1130).
    expect(diffDaysPHT(p.from, p.to)).toBeLessThan(3660)
    expect(p.from < '2020-01-01').toBe(true)
  })

  it('does not clamp the boundary to the page window — the last bucket is usually partial', () => {
    // Window ends 14 Sep; the last weekly bucket starts 14 Sep and its bar counts the pile
    // at the END of that week. Clamping the boundary to `to` would report a different day.
    const p = viewParams(base, { card: 'flow', drill: [{ key: 'bar', value: 'open' }, { key: 'bucket', value: '2026-09-14' }] }, TODAY)
    expect(p.openAsOf).toBe('2026-09-21')
  })

  it('never leaks the bar marker into the URL or the RPC input', () => {
    // `bar` is a marker for seriesDrillBasis, not a filter. Without its own `case` in
    // viewParams the `default:` arm writes `p.bar`, which then rides into both.
    const p = viewParams(base, { card: 'flow', drill: [{ key: 'bar', value: 'open' }, { key: 'bucket', value: '2026-08-17' }] }, TODAY)
    expect((p as unknown as Record<string, unknown>).bar).toBeUndefined()
  })

  it('survives the round trip through the URL — an unlisted key is dropped silently', () => {
    expect(CI_DRILL_KEYS).toContain('bar')
    const v = parseCiView('flow|bar=open|bucket=2026-08-17')!
    expect(v.drill).toEqual([{ key: 'bar', value: 'open' }, { key: 'bucket', value: '2026-08-17' }])
    expect(viewParams(base, v, TODAY).openAsOf).toBe('2026-08-24')
  })

  it('names the bar in the breadcrumb by its series name, not its key', () => {
    const c = breadcrumbs({ card: 'flow', drill: [{ key: 'bar', value: 'open' }, { key: 'bucket', value: '2026-08-17' }] }, { by: 'week' })
    expect(c.map((x) => x.label)).toEqual(['All CIs', 'New vs resolved', 'Open at end', '17 Aug'])
  })

  it('a bare drill off the card is unchanged — the inflow, as it always was', () => {
    const p = viewParams(base, { card: 'flow', drill: [{ key: 'bucket', value: '2026-08-17' }] }, TODAY)
    expect(p.basis).toBe('filed')
    expect([p.from, p.to]).toEqual(['2026-08-17', '2026-08-23'])
    expect(p.openAsOf).toBeNull()
  })

  // The card counts CCTV requests still outstanding, so a drill off it must start from
  // that set. Without the predicate the panel's "Incidents behind this view" table and
  // the CSV export off it listed every incident in the window — one outstanding
  // hand-over, nine unrelated incidents, ten rows exported.
  it('seeds the outstanding-hand-overs card with its own CCTV predicate', () => {
    expect(base.cctv).toBeNull()
    expect(viewParams(base, { card: 'cctv_out', drill: [] }, TODAY).cctv).toBe('outstanding')
    // ...and a site drill under it NARROWS rather than replacing it.
    const p = viewParams(base, { card: 'cctv_out', drill: [{ key: 'det', value: 'd1' }] }, TODAY)
    expect([p.cctv, p.det]).toEqual(['outstanding', 'd1'])
    // Every other card is untouched.
    expect(viewParams(base, { card: 'sites', drill: [] }, TODAY).cctv).toBeNull()
  })

  // The L5 insight counts the AWAITING stock and used to open the lag card with no bar
  // named, so the drill re-queried on `emailed` — reports that HAVE been sent. Not one
  // of the incidents it named could appear in it.
  it('the lag card awaiting bar drills the live resolved-not-yet-emailed pile', () => {
    const p = viewParams(base, { card: 'lag', drill: [{ key: 'bar', value: 'awaiting' }] }, TODAY)
    expect(p.stage).toEqual(['resolved'])
    expect(p.basis).toBe('filed')
    expect(p.to).toBe(TODAY)
    expect(p.from < '2020-01-01').toBe(true)
    expect(p.openAsOf).toBeNull()
    // A bare drill off the card is still its emailed median, unchanged.
    const bare = viewParams(base, { card: 'lag', drill: [] }, TODAY)
    expect(bare.basis).toBe('emailed')
    expect(bare.stage).toEqual(['emailed'])
  })

  it('names the lag bars in the breadcrumb by their series names', () => {
    const c = breadcrumbs({ card: 'lag', drill: [{ key: 'bar', value: 'awaiting' }] }, { by: 'week' })
    expect(c.map((x) => x.label)).toEqual(['All CIs', 'Resolved → emailed', 'Awaiting email'])
  })
})

describe('the When and quality drills (migration 20260915150000)', () => {
  const base = () => parseCiStatsParams(new URLSearchParams(), TODAY)

  it('an hour x day cell narrows to BOTH the weekday and the hour, as numbers', () => {
    const p = viewParams(base(), { card: 'hours', drill: [{ key: 'dow', value: '5' }, { key: 'hour', value: '13' }] }, TODAY)
    expect(p.dow).toBe(5)
    expect(p.hour).toBe(13)
    // Numbers, not the strings the URL carries: the RPC casts ::int and the
    // `default` arm of viewParams would have written the raw string straight on.
    expect(typeof p.hour).toBe('number')
  })

  it('midnight is a real hour and survives the round trip', () => {
    // `Number('')` is 0 and 0 is falsy — the two ways an hour of 0 gets lost.
    const p = viewParams(base(), { card: 'hours', drill: [{ key: 'hour', value: '0' }] }, TODAY)
    expect(p.hour).toBe(0)
    expect(serializeCiStatsParams(p, TODAY).get('hour')).toBe('0')
    expect(parseCiStatsParams(serializeCiStatsParams(p, TODAY), TODAY).hour).toBe(0)
  })

  it('an out-of-range or empty hour/weekday narrows NOTHING rather than selecting midnight', () => {
    for (const v of ['', '24', '-1', 'x']) {
      expect(viewParams(base(), { card: 'hours', drill: [{ key: 'hour', value: v }] }, TODAY).hour).toBeNull()
    }
    for (const v of ['', '0', '8', 'x']) {
      expect(viewParams(base(), { card: 'dow', drill: [{ key: 'dow', value: v }] }, TODAY).dow).toBeNull()
    }
  })

  it('the quality gauges drill to the GAP, and 1 is its complement', () => {
    const gap = viewParams(base(), { card: 'gauges', drill: [{ key: 'gps', value: '0' }, { key: 'filed24', value: '0' }, { key: 'time_spent', value: '0' }, { key: 'photos', value: '0' }, { key: 'video', value: '0' }] }, TODAY)
    expect([gap.gps, gap.filed24, gap.timeSpent, gap.photos, gap.video]).toEqual([false, false, false, false, false])
    const had = viewParams(base(), { card: 'gauges', drill: [{ key: 'gps', value: '1' }] }, TODAY)
    expect(had.gps).toBe(true)
  })

  it('the CCTV gauge drills to its own set — requested with no form', () => {
    expect(viewParams(base(), { card: 'gauges', drill: [{ key: 'cctv', value: 'no_form' }] }, TODAY).cctv).toBe('no_form')
    expect(parseCiStatsParams(new URLSearchParams('cctv=no_form'), TODAY).cctv).toBe('no_form')
    // ...and a value the RPC does not know is still dropped rather than passed through.
    expect(parseCiStatsParams(new URLSearchParams('cctv=nonsense'), TODAY).cctv).toBeNull()
  })

  it('every new key survives serialize -> parse, including the falsy ones', () => {
    const p = { ...base(), gps: false, timeSpent: false, filed24: false, hour: 0, dow: 1, cctv: 'no_form' as const }
    const back = parseCiStatsParams(serializeCiStatsParams(p, TODAY), TODAY)
    expect({ gps: back.gps, timeSpent: back.timeSpent, filed24: back.filed24, hour: back.hour, dow: back.dow, cctv: back.cctv })
      .toEqual({ gps: false, timeSpent: false, filed24: false, hour: 0, dow: 1, cctv: 'no_form' })
  })

  it('an unset key emits nothing — a default must not become a filter in the URL', () => {
    const sp = serializeCiStatsParams(base(), TODAY)
    for (const k of ['gps', 'time_spent', 'filed24', 'hour', 'dow']) expect(sp.has(k)).toBe(false)
  })

  it('reaches the RPC under the names the SQL reads', () => {
    const p = { ...base(), gps: false, timeSpent: false, filed24: true, hour: 13, dow: 5 }
    const rpc = toRpcInput(p, { mcdoClientId: null, targets: DEFAULT_TARGETS })
    expect(rpc.gps).toBe(false)
    expect(rpc.time_spent).toBe(false)
    expect(rpc.filed24).toBe(true)
    expect(rpc.hour).toBe(13)
    expect(rpc.dow).toBe(5)
  })

  it('breadcrumbs read as the thing that was clicked, not as "gps: 0"', () => {
    const crumbs = breadcrumbs({ card: 'hours', drill: [{ key: 'dow', value: '5' }, { key: 'hour', value: '13' }] }, { by: 'day' })
    expect(crumbs.map((c) => c.label)).toEqual(['All CIs', 'Hour bands', 'Friday', '13:00'])
    const q = breadcrumbs({ card: 'gauges', drill: [{ key: 'gps', value: '0' }, { key: 'cctv', value: 'no_form' }] }, { by: 'day' })
    expect(q.map((c) => c.label)).toEqual(['All CIs', 'Report quality', 'No GPS', 'Requested, no form'])
  })
})
