import { describe, it, expect } from 'vitest'
import { parseView, serializeView, viewParams, bucketRange, bucketStart, lastBucketsFrom, breadcrumbs, cardCohort } from './view'
import type { View } from './view'
import { parseUirStatsParams, serializeUirStatsParams } from './params'

const TODAY = '2026-09-03'

describe('parseView / serializeView', () => {
  it('round-trips a card with a drill trail and ignores unknown keys', () => {
    const v = parseView('types|type=CCTV|det=abc-123|bogus=1')
    expect(v).toEqual({ card: 'types', drill: [{ key: 'type', value: 'CCTV' }, { key: 'det', value: 'abc-123' }] })
    expect(serializeView(v)).toBe('types|type=CCTV|det=abc-123')
    expect(serializeView(null)).toBeNull()
    expect(parseView('')).toBeNull()
    expect(parseView('types|type=Lock%20and%20Keys')!.drill[0].value).toBe('Lock and Keys')
  })
})

describe('bucketRange', () => {
  it('spans a day, a Monday week, or a month', () => {
    expect(bucketRange('2026-09-02', 'day')).toEqual({ from: '2026-09-02', to: '2026-09-02' })
    expect(bucketRange('2026-08-31', 'week')).toEqual({ from: '2026-08-31', to: '2026-09-06' })
    expect(bucketRange('2026-08-01', 'month')).toEqual({ from: '2026-08-01', to: '2026-08-31' })
  })
})

describe('viewParams', () => {
  it('narrows the page params by every drill step', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-05-01&to=2026-09-02&by=month'), TODAY)
    const p = viewParams(base, { card: 'period', drill: [{ key: 'bucket', value: '2026-08-01' }, { key: 'status', value: 'rejected' }, { key: 'type', value: 'CCTV' }] })
    expect(p.from).toBe('2026-08-01'); expect(p.to).toBe('2026-08-31')
    expect(p.status).toEqual(['rejected']); expect(p.type).toEqual(['CCTV'])
    expect(viewParams(base, { card: 'x', drill: [{ key: 'risk', value: 'red' }, { key: 'det', value: 'd1' }] })).toMatchObject({ risk: ['red'], det: 'd1' })
  })

  // The case above is a COMPLETE interior month, which is why it passed while the
  // partial buckets at either end silently widened the window past what the user
  // selected — the drill showed days that were never in the bar that was clicked.
  it('clamps a partial LEADING bucket to the selected range', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-09-03&to=2026-09-11&by=week'), TODAY)
    // The first bar of that range belongs to the week beginning Mon 31 Aug.
    expect(bucketRange('2026-08-31', 'week')).toEqual({ from: '2026-08-31', to: '2026-09-06' })
    const p = viewParams(base, { card: 'period', drill: [{ key: 'bucket', value: '2026-08-31' }] })
    expect(p.from).toBe('2026-09-03')   // not 2026-08-31
    expect(p.to).toBe('2026-09-06')
  })

  it('clamps a partial TRAILING bucket to the selected range', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-05-01&to=2026-09-02&by=month'), TODAY)
    const p = viewParams(base, { card: 'period', drill: [{ key: 'bucket', value: '2026-09-01' }] })
    expect(p.from).toBe('2026-09-01')
    expect(p.to).toBe('2026-09-02')     // not 2026-09-30
  })

  // The period card's list is UNGUARDED — unlike `day`, a `bucket` drill does not
  // check `has(drill, 'bucket')` — so a bucket drill can follow a bucket drill, and the
  // second level lists the DAYS inside the first. viewParams used to widen each bucket
  // with `base.by`, the ORIGINAL grouping, before clamping. The clamp cannot widen, so
  // under by=month the second click was a complete no-op: the breadcrumb grew a rung and
  // the cohort never changed. Verified in a browser after the fix: 4 buckets -> 31 days -> 1 day.
  const drilled = (base: ReturnType<typeof parseUirStatsParams>, ...buckets: string[]) =>
    viewParams(base, { card: 'period', drill: buckets.map((value) => ({ key: 'bucket' as const, value })) })

  it('by=month: a day clicked inside the drilled month narrows to that day', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-09-30&by=month'), TODAY)
    expect(base.by).toBe('month')
    const month = drilled(base, '2026-08')
    expect([month.from, month.to]).toEqual(['2026-08-01', '2026-08-31'])
    const day = drilled(base, '2026-08', '2026-08-15')
    expect([day.from, day.to]).toEqual(['2026-08-15', '2026-08-15'])
    expect([day.from, day.to]).not.toEqual([month.from, month.to])
  })

  it('by=week: a day inside the drilled week narrows to that day, not to the next seven', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-09-30&by=week'), TODAY)
    const week = drilled(base, '2026-08-03')
    expect([week.from, week.to]).toEqual(['2026-08-03', '2026-08-09'])
    const day = drilled(base, '2026-08-03', '2026-08-05')
    expect([day.from, day.to]).toEqual(['2026-08-05', '2026-08-05'])
  })

  it('a later bucket rung still never widens what an earlier one narrowed', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-09-30&by=month'), TODAY)
    const deep = drilled(base, '2026-08', '2026-08-15')
    const wider = drilled(base, '2026-08', '2026-08-15', '2026-09-20')
    expect(wider.from >= deep.from).toBe(true)
    expect(wider.to <= deep.to).toBe(true)
  })

  it('leaves a bucket wholly inside the range untouched', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-05-01&to=2026-09-02&by=month'), TODAY)
    const p = viewParams(base, { card: 'period', drill: [{ key: 'bucket', value: '2026-07-01' }] })
    expect(p.from).toBe('2026-07-01'); expect(p.to).toBe('2026-07-31')
  })
})

describe('breadcrumbs', () => {
  it('starts with All UIRs, then the card, then one crumb per drill with a readable label', () => {
    const v = { card: 'types', drill: [{ key: 'type' as const, value: 'CCTV' }, { key: 'det' as const, value: 'd1' }] }
    const crumbs = breadcrumbs(v, { by: 'month', names: { det: { d1: 'McDo Camarin' } } })
    expect(crumbs.map((c) => c.label)).toEqual(['All UIRs', 'Incident types', 'CCTV', 'McDo Camarin'])
    expect(crumbs[0].view).toBeNull()
    expect(crumbs[1].view).toEqual({ card: 'types', drill: [] })
    expect(crumbs[2].view).toEqual({ card: 'types', drill: [{ key: 'type', value: 'CCTV' }] })
    expect(breadcrumbs({ card: 'period', drill: [{ key: 'bucket', value: '2026-08-01' }] }, { by: 'month' }).map((c) => c.label)).toEqual(['All UIRs', 'UIRs per period', 'Aug 2026'])
  })
})

describe('PR2 drills', () => {
  const base = parseUirStatsParams(new URLSearchParams('from=2026-05-01&to=2026-08-31&by=month'), '2026-09-04')
  it('day drill narrows to one day grouped by day', () => {
    const v = parseView('calendar|day=2026-08-12')!
    expect(viewParams(base, v)).toMatchObject({ from: '2026-08-12', to: '2026-08-12', by: 'day' })
  })
  it('hour and dow drills become numeric filters; booleans become booleans', () => {
    const v = parseView('hour-dow|hour=20|dow=6|gps=1|photos=0')!
    expect(viewParams(base, v)).toMatchObject({ hour: 20, dow: 6, gps: true, photos: false })
  })
  it('labels the new crumbs in words', () => {
    const v = parseView('hour-dow|hour=20|dow=6')!
    expect(breadcrumbs(v, { by: 'month' }).map((c) => c.label)).toEqual(['All UIRs', 'Hour × day', '8–9 pm', 'Saturday'])
    expect(breadcrumbs(parseView('quality|gps=1')!, { by: 'month' }).map((c) => c.label)).toEqual(['All UIRs', 'Report quality flags', 'GPS captured'])
    expect(breadcrumbs(parseView('calendar|day=2026-08-12')!, { by: 'month' }).map((c) => c.label)).toEqual(['All UIRs', 'Calendar', '12 Aug'])
  })
  it('round-trips a two-key repeat-issue drill', () => {
    const v: View = { card: 'repeat', drill: [{ key: 'det', value: 'abc' }, { key: 'type', value: 'CCTV / DVR' }] }
    expect(parseView(serializeView(v))).toEqual(v)
  })
})

// ---------------------------------------------------------------------------------
// The basis/date contract (lib/stats/basis.ts, owner ruling 2026-09-11) — the UIR twin
// of lib/ci-stats/view.test.ts. A drill inherits the cohort of the card clicked.
describe('uir view — cardCohort', () => {
  it('leaves a cohort card on the page basis and window', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&basis=decided'), TODAY)
    const p = cardCohort(base, 'sites')
    expect(p.basis).toBe('decided')
    expect(p.from).toBe('2026-08-01')
  })

  it('pins time-to-a-decision to the decided date even on the incident basis', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31'), TODAY)
    expect(base.basis).toBe('incident')
    expect(cardCohort(base, 'turnaround').basis).toBe('decided')
    // A pending report has no decision date, so the status filter cannot carry it.
    expect(cardCohort(base, 'turnaround').status).not.toContain('pending')
  })

  it('sends the waterfall drill to the submitted basis the whole card is computed on', () => {
    // The reported instance: every figure on that card comes from the RPC's forced
    // submitted-basis unbounded set, so re-querying its rows on the page basis described
    // a different pile from the one drawn.
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31'), TODAY)
    expect(cardCohort(base, 'waterfall').basis).toBe('submitted')
    expect(cardCohort(base, 'waterfall').from).toBe('2026-08-01')
  })

  it('drops the window for the stocks, and keeps every non-date filter', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&basis=decided&status=approved&city=Makati'), TODAY)
    for (const card of ['backlog-age', 'pending-over-time']) {
      const p = cardCohort(base, card)
      expect(p.from).toBe('2000-01-01')
      expect(p.basis).toBe('submitted')
      // `pending` ONLY, not all four. Every stock card here counts the pending pile —
      // backlog_age's four buckets are each `review_status = 'pending'` — so carrying all
      // four statuses opened a panel of 9,863 rows under a card showing 153.
      expect(p.status).toEqual(['pending'])
      expect(p.city).toBe('Makati')
    }
  })

  // The waterfall is one card drawn from two different cohorts, and only its two decision
  // bars carry a drill. The card as a whole is the RPC's forced submitted-basis set, but
  // Approved/Rejected count what was DECIDED in the window — so a drill off those two has
  // to switch basis or it lists what was FILED instead (3,978 on the bar, 3,536 in the
  // panel, measured on prod 2026-09-14).
  it('drills the waterfall decision bars on the decided basis, not the card basis', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31'), TODAY)
    for (const status of ['approved', 'rejected']) {
      const p = viewParams(base, { card: 'waterfall', drill: [{ key: 'status', value: status }] })
      expect(p.basis, status).toBe('decided')
      expect(p.status, status).toEqual([status])
      expect(p.from, status).toBe('2026-08-01')
      expect(p.to, status).toBe('2026-08-31')
    }
  })

  it('still drills the waterfall AS A WHOLE on the submitted basis', () => {
    // The bar-level rule must not leak upward: with no drill step there is no series, so
    // the card's own `drill` still governs.
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31'), TODAY)
    expect(viewParams(base, { card: 'waterfall', drill: [] }).basis).toBe('submitted')
    // ...and a drill that names something OTHER than a series keeps the card basis too.
    expect(viewParams(base, { card: 'waterfall', drill: [{ key: 'det', value: 'd1' }] }).basis).toBe('submitted')
  })

  it('sends a drill off the incident-pinned When cards to the incident basis, not the page basis', () => {
    // The follow-up named in lib/uir-stats/basis.ts is done: uir_stats now computes these
    // two off an incident-basis pass, so a drill has to re-query on the same basis or the
    // panel lists a different population from the card that was clicked.
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&basis=submitted'), TODAY)
    for (const card of ['hour-dow', 'dow']) expect(cardCohort(base, card).basis, card).toBe('incident')
    // `calendar` is deliberately NOT pinned: it reads `daily`, which buckets by basis_day,
    // so its membership and its placement are already the same date.
    expect(cardCohort(base, 'calendar').basis).toBe('submitted')
  })

  it('is what viewParams starts from', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31'), TODAY)
    const p = viewParams(base, { card: 'turnaround', drill: [{ key: 'type', value: 'Theft' }] })
    expect(p.basis).toBe('decided')
    expect(p.type).toEqual(['Theft'])
    const q = viewParams(base, { card: 'backlog-age', drill: [{ key: 'det', value: 'd1' }] })
    expect(q.from).toBe('2000-01-01')
    expect(q.det).toBe('d1')
  })
})

// ---------------------------------------------------------------------------------
// `since` and `nosa` — the two drill keys the Notable Changes insights needed (findings
// D1 and D2 of the 2026-09-11 components review).
describe('uir view — lastBucketsFrom mirrors the RPC last3 CTE', () => {
  // Every expectation below was taken from PROD, not derived here:
  //   select (date_trunc(by, (to::timestamp - (('1 '||by)::interval * 2))))::date
  // which is the g = 2 term of `last3` in 20260911120000. Postgres weeks start MONDAY
  // and its month arithmetic clamps, so this is the half a hand-rolled mirror gets wrong.
  const CASES: [string, 'day' | 'week' | 'month', string][] = [
    ['2026-09-14', 'day', '2026-09-12'], ['2026-09-14', 'week', '2026-08-31'], ['2026-09-14', 'month', '2026-07-01'],
    ['2026-09-13', 'day', '2026-09-11'], ['2026-09-13', 'week', '2026-08-24'], ['2026-09-13', 'month', '2026-07-01'],
    ['2026-01-01', 'day', '2025-12-30'], ['2026-01-01', 'week', '2025-12-15'], ['2026-01-01', 'month', '2025-11-01'],
    ['2026-03-31', 'day', '2026-03-29'], ['2026-03-31', 'week', '2026-03-16'], ['2026-03-31', 'month', '2026-01-01'],
    ['2026-02-28', 'day', '2026-02-26'], ['2026-02-28', 'week', '2026-02-09'], ['2026-02-28', 'month', '2025-12-01'],
    ['2026-05-31', 'day', '2026-05-29'], ['2026-05-31', 'week', '2026-05-11'], ['2026-05-31', 'month', '2026-03-01'],
    ['2026-12-31', 'day', '2026-12-29'], ['2026-12-31', 'week', '2026-12-14'], ['2026-12-31', 'month', '2026-10-01'],
    ['2026-08-16', 'day', '2026-08-14'], ['2026-08-16', 'week', '2026-07-27'], ['2026-08-16', 'month', '2026-06-01'],
  ]
  it.each(CASES)('the third-most-recent bucket of a window ending %s by %s starts %s', (to, by, expected) => {
    expect(lastBucketsFrom(to, by, 3)).toBe(expected)
  })

  it('bucketStart is the inverse of bucketRange', () => {
    for (const by of ['day', 'week', 'month'] as const) {
      for (const d of ['2026-09-14', '2026-01-01', '2026-02-28', '2026-08-31']) {
        const r = bucketRange(bucketStart(d, by), by)
        expect(r.from <= d && d <= r.to).toBe(true)
      }
    }
  })

  it('n = 1 is the bucket the window ends in', () => {
    expect(lastBucketsFrom('2026-09-14', 'day', 1)).toBe('2026-09-14')
    expect(lastBucketsFrom('2026-09-14', 'week', 1)).toBe('2026-09-14') // a Monday
    expect(lastBucketsFrom('2026-09-13', 'week', 1)).toBe('2026-09-07') // a Sunday -> that Monday
    expect(lastBucketsFrom('2026-09-14', 'month', 1)).toBe('2026-09-01')
  })
})

describe('uir view — since and nosa', () => {
  it('since narrows the window and never widens it', () => {
    const base = parseUirStatsParams(new URLSearchParams('from=2026-08-16&to=2026-09-14'), TODAY)
    const p = viewParams(base, { card: 'repeat', drill: [{ key: 'det', value: 'd1' }, { key: 'type', value: 'CCTV' }, { key: 'since', value: '2026-09-12' }] })
    expect(p.from).toBe('2026-09-12')
    expect(p.to).toBe('2026-09-14')
    // A `since` that predates the page window is CLAMPED, exactly as the SQL drops a
    // last3 bucket that falls outside the range.
    const q = viewParams(base, { card: 'repeat', drill: [{ key: 'since', value: '2026-01-01' }] })
    expect(q.from).toBe('2026-08-16')
  })

  it('nosa is a tri-state flag on the params, like the other four', () => {
    const base = parseUirStatsParams(new URLSearchParams(''), TODAY)
    expect(base.nosa).toBeNull()
    expect(viewParams(base, { card: 'dq', drill: [{ key: 'nosa', value: '1' }] }).nosa).toBe(true)
    expect(viewParams(base, { card: 'dq', drill: [{ key: 'nosa', value: '0' }] }).nosa).toBe(false)
  })

  it('survives a URL round trip', () => {
    const base = parseUirStatsParams(new URLSearchParams('nosa=1'), TODAY)
    expect(base.nosa).toBe(true)
    expect(parseUirStatsParams(serializeUirStatsParams(base, TODAY), TODAY).nosa).toBe(true)
    expect(parseView('repeat|det=d1|type=CCTV|since=2026-09-12')?.drill.map((d) => d.key)).toEqual(['det', 'type', 'since'])
  })

  it('labels both in the breadcrumb', () => {
    const crumbs = breadcrumbs({ card: 'dq', drill: [{ key: 'nosa', value: '1' }] }, { by: 'day' })
    expect(crumbs.at(-1)!.label).toBe('No Security Assistant')
    const sc = breadcrumbs({ card: 'repeat', drill: [{ key: 'since', value: '2026-09-12' }] }, { by: 'day' })
    expect(sc.at(-1)!.label).toBe('From 12 Sep')
  })
})

// ---------------------------------------------------------------------------------
// GAP (a) of the 2026-09-14 owner ruling: the waterfall's FILED bar.
//
//   Filed             -> submitted   ← this block
//   Approved/Rejected -> decided     ← shipped in #1130
//   Opening/Closing   -> stocks, non-clickable
//
// Measured on prod, default 30-day window (2026-08-16..2026-09-14, all clients,
// deleted_at is null):
//
//   Filed bar, whatever the status chips say        3,771
//   its drill with the page chipped to 'pending'      144   <- what shipped
//   its drill with the page chipped to 'approved'   3,536   <- what shipped
//   Approved bar / Rejected bar                3,978 / 96
//
// Two separate defects, both on this one bar: it had no drill at all, and the drill it
// would have inherited carries a status chip the CARD ignores (the `bl` CTE re-queries
// with all four statuses, 20260911120000 l.225 — the card's own hint says so out loud).
describe('uir view — the waterfall Filed bar', () => {
  const WINDOW = 'from=2026-08-16&to=2026-09-14'

  it('drills on the submitted basis, over the page window', () => {
    const base = parseUirStatsParams(new URLSearchParams(WINDOW), TODAY)
    const p = viewParams(base, { card: 'waterfall', drill: [{ key: 'bar', value: 'filed' }] })
    expect(p.basis).toBe('submitted')
    expect([p.from, p.to]).toEqual(['2026-08-16', '2026-09-14'])
  })

  it('NEUTRALISES a status chip the card itself ignores', () => {
    // THE positive control for 2b. With the page chipped to pending the drilled cohort
    // must be the Filed bar's own 3,771, not the 144 that chip selects. Shipped code
    // fails exactly this line.
    const chipped = parseUirStatsParams(new URLSearchParams(`${WINDOW}&status=pending`), TODAY)
    expect(chipped.status).toEqual(['pending'])
    const p = viewParams(chipped, { card: 'waterfall', drill: [{ key: 'bar', value: 'filed' }] })
    expect(p.status).toEqual(['pending', 'for_revision', 'approved', 'rejected'])
    // …and the same for the whole-card drill, which reads the same bar.
    expect(viewParams(chipped, { card: 'waterfall', drill: [] }).status).toEqual(['pending', 'for_revision', 'approved', 'rejected'])
  })

  it('still lets the decision bars narrow to their own status', () => {
    // Neutralising runs BEFORE the series branch, so Approved/Rejected are unaffected:
    // the loop's `case 'status'` narrows afterwards. 3,978 and 96 on prod.
    const chipped = parseUirStatsParams(new URLSearchParams(`${WINDOW}&status=pending`), TODAY)
    for (const st of ['approved', 'rejected']) {
      const p = viewParams(chipped, { card: 'waterfall', drill: [{ key: 'status', value: st }] })
      expect(p.basis).toBe('decided')
      expect(p.status).toEqual([st])
    }
  })

  it("'bar' is a MARKER and must narrow nothing itself", () => {
    // viewParams has a `default:` arm that writes p[key] = value. Without an explicit
    // `case 'bar': break` this leaks a stray `bar` param into the URL and the RPC input.
    const base = parseUirStatsParams(new URLSearchParams(WINDOW), TODAY)
    const p = viewParams(base, { card: 'waterfall', drill: [{ key: 'bar', value: 'filed' }] })
    expect('bar' in p).toBe(false)
    expect(serializeUirStatsParams(p, TODAY).has('bar')).toBe(false)
  })

  it('survives a URL round trip and reads properly in the breadcrumb', () => {
    // parseView drops any key not in DRILL_KEYS, so 'bar' would silently vanish.
    expect(parseView('waterfall|bar=filed')?.drill).toEqual([{ key: 'bar', value: 'filed' }])
    const crumbs = breadcrumbs({ card: 'waterfall', drill: [{ key: 'bar', value: 'filed' }] }, { by: 'day' })
    expect(crumbs.at(-1)!.label).toBe('Filed in period')
  })
})
