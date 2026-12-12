// components/ci-stats/__tests__/CiDetailPanel.keys.test.tsx
/** @vitest-environment jsdom */
//
// THE FOCUSED RECHECK both reviewers of the statistics dashboards asked for, on the
// Critical Incident side: **every drill requests sufficient fields AND preserves its
// originating cohort.** The UIR dashboard already had the first half
// (components/uir-stats/__tests__/DetailPanel.keys.test.tsx); this is its twin, plus the
// cohort half the basis/date contract made checkable.
//
// PART 1 — the partial-response contract, both directions.
// The panel fires ONE narrowed ci_stats call per opened drill, asking only for the keys
// that card needs. `p.keys` is honoured by omission: a key that was not asked for is
// ABSENT from the response, never null — so a card that reads it gets `undefined` and
// `.map()` throws. TypeScript cannot see any of this, because the merged result is typed
// as a complete `CiStatsResult`. The test drives the REAL `cardList` through a recording
// Proxy so it cannot drift from what the panel actually reads:
//   · a read of a key ciKeysForCard() did not request THROWS (the crash direction);
//   · a requested key the card never touches FAILS (the over-fetch direction — "just ask
//     for everything" is a non-fix, since each grouped pass costs real time).
//
// PART 2 — the cohort contract. A drill inherits the cohort of the card that was clicked,
// so `cardCohort` must agree with what `CI_CARD_BASIS` declares, for every card, with the
// page deliberately on a NON-default basis (otherwise a card that silently inherits the
// page basis is indistinguishable from one that declares it).
//
// Trails are enumerated from BOTH directions, because neither alone is complete:
//   · outward — walk what a card's own rows emit, to a fixpoint, over every subset;
//   · inward  — scan source for the trails the dashboard and the insight rules OPEN the
//     panel with. On this page the entry points live in the DASHBOARD
//     (`openDrill('area', 'city', …)`), not in the cards, which only expose callbacks.
import { readFileSync } from 'node:fs'
import { describe, it, expect, vi } from 'vitest'
import { cardList, liveList } from '../CiDetailPanel'
import { ciKeysForCard, CI_KEYS_BY_CARD, CI_RESULT_KEYS, type CiKey } from '@/lib/ci-stats/keys'
import { CARD_LABEL, cardCohort, type CiDrill, type CiDrillKey } from '@/lib/ci-stats/view'
import { CI_CARD_BASIS } from '@/lib/ci-stats/basis'
import { parseCiStatsParams } from '@/lib/ci-stats/params'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { FIXTURE } from '@/lib/ci-stats/__fixtures__/result'
import type { CiStatsNow, CiStatsResult } from '@/lib/ci-stats/types'

// The panel imports the page's server actions at module scope; the contract under test is
// pure, so stub them rather than dragging lib/supabase/server into jsdom.
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/stats/actions', () => ({
  getCiStatsAction: vi.fn(), getCiStatsNowAction: vi.fn(), getCiStatsRowsAction: vi.fn(),
}))
vi.mock('@/app/dashboard/reports/securityassistant/critical-incident/assign-actions', () => ({
  assignIncident: vi.fn(), getUirsBeforeIncident: vi.fn(),
}))

/** The panel header's KPI strip renders on every card, so `kpis` is always requested. */
const HEADER_KEYS: CiKey[] = ['kpis']

/**
 * The shared fixture's arrays are deliberately empty (it exists for the summary tests), and
 * an empty list emits no drills and reads nothing — which would make every arm below pass
 * vacuously. Populate every key a `cardList` branch touches, shaped rather than realistic.
 */
const FULL: CiStatsResult = {
  ...FIXTURE,
  series_stage: [{ bucket: '2026-08-01', stage: 'open', n: 2 }, { bucket: '2026-08-08', stage: 'emailed', n: 1 }],
  series_risk: [{ bucket: '2026-08-01', risk: 'red', n: 2 }, { bucket: '2026-08-08', risk: 'blue', n: 1 }],
  crit_hist: { counts: [1, 0, 1, 0, 1, 0, 1, 0, 1, 0], median: 5, n: 5 },
  by_area_city: [{ area: 'NCR', city: 'Quezon City', n: 3, open: 1 }, { area: 'NCR', city: 'Makati', n: 1, open: 0 }],
  by_region_pc: [{ region: 'NCR-1', pc: 'PC-9', n: 2, open: 1 }, { region: null, pc: null, n: 1, open: 0 }],
  sites: [
    { detachment_id: 'det-a', site: 'Alpha', n: 3, open: 1, median_crit: 5, oldest_open_days: 9, photo_rate: 0.5 },
    { detachment_id: null, site: 'No site', n: 1, open: 0, median_crit: null, oldest_open_days: 0, photo_rate: 0 },
  ],
  by_sa: [{ sa_id: 'sa-1', name: 'Cruz', filed: 3, open: 1, lag_p50_h: 4, over_24h: 0, cctv_requested: 1, form_missing: 0, crit_med: 5, agency_med: 5, guard_med: 5, hours: 2, time_missing: 0 }],
  by_resolver: [{ user_id: 'u-1', name: 'Reyes', resolved: 2, p50_d: 4, within_target: 2, owned_now: 1, last_resolved: '2026-08-20T00:00:00Z' }],
  calendar: [{ day: '2026-08-01', n: 2 }, { day: '2026-08-14', n: 1 }],
  filing_lag_hist: { lt2h: 1, h2_24: 1, d1_3: 1, d3_7: 0, gt7: 1 },
  cctv: {
    ...FIXTURE.cctv,
    funnel: { requested: 4, form: 2, given: 1, requested_form: 2, requested_given: 1 },
    outstanding: [
      { id: 'i-1', ref: 'INC-1', site: 'Alpha', detachment_id: 'det-a', stage: 'open', requested_at: '2026-08-02T00:00:00Z', days_since: 9, form: false },
      { id: 'i-2', ref: 'INC-2', site: 'Alpha', detachment_id: 'det-a', stage: 'open', requested_at: '2026-08-03T00:00:00Z', days_since: 8, form: true },
      { id: 'i-3', ref: 'INC-3', site: null, detachment_id: null, stage: 'open', requested_at: null, days_since: null, form: false },
    ],
  },
  resolution: {
    ...FIXTURE.resolution,
    flow: [
      { bucket: '2026-08-01', new: 2, resolved: 1, open_at_end: 4 },
      { bucket: '2026-08-08', new: 1, resolved: 2, open_at_end: 3 },
    ],
  },
}

/** The live board's own shape. Stock cards read this, never the period result. */
const NOW: CiStatsNow = {
  generated_at: '2026-09-11T12:00:00+08:00',
  targets: { resolve_days: 14, email_days: 2 },
  tiles: { open: 5, past_target: 1, past_30d: 1, oldest_days: 40, oldest_ref: 'INC-9', oldest_id: 'i-9', median_age_days: 8, awaiting_email: 1, awaiting_past_target: 0, cctv_outstanding: 2, cctv_no_form: 1 },
  // An owner row with a NULL user_id is the explicit unowned state the reviewer asked for.
  owners: [
    { user_id: 'u-1', name: 'Reyes', open: 3, oldest_days: 40, past_target: 1 },
    { user_id: null, name: null, open: 2, oldest_days: 5, past_target: 0 },
  ],
  age_buckets: { lt7: 2, d7_14: 1, d14_30: 1, gt30: 1 },
  cases: [],
  awaiting: [],
}

const ALL_KEYS = CI_RESULT_KEYS as readonly CiKey[]

/** Records which top-level keys a call touched; throws on an unrequested one. */
function watch(allowed?: readonly CiKey[]) {
  const touched = new Set<CiKey>()
  const proxy = new Proxy(FULL, {
    get(target, prop, receiver) {
      const k = prop as CiKey
      if (ALL_KEYS.includes(k)) {
        touched.add(k)
        // Exactly what the RPC does: the key is not there at all.
        if (allowed && !allowed.includes(k)) throw new Error(`read of unrequested key '${k}'`)
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  return { proxy, touched }
}

/**
 * ENTRY trails — the drills the dashboard or an insight rule opens the panel WITH, before
 * the user has clicked anything inside it. An outward walk from an empty trail never finds
 * these. Scanned from source rather than hand-listed so a new entry point is picked up
 * without anyone remembering to add it here. Two shapes on this page:
 *   openDrill('card', 'key', …)            — the dashboard's card callbacks
 *   view: 'card|key=value'                 — lib/ci-stats/insights.ts, split by the dashboard
 *
 * A regex over source has exactly one failure mode — going blind and reporting nothing —
 * so the counts are asserted below. House pattern from scripts/check-stats-keys.mjs:
 * "the matcher is blind, not the file clean".
 */
function scanEntryTrails(): { byCard: Map<string, Set<CiDrillKey>>; cards: Set<string>; sites: number } {
  const byCard = new Map<string, Set<CiDrillKey>>()
  const cards = new Set<string>()
  let sites = 0
  const add = (card: string, key?: string) => {
    sites += 1
    cards.add(card)
    if (!key) return
    const set = byCard.get(card) ?? new Set<CiDrillKey>()
    set.add(key as CiDrillKey)
    byCard.set(card, set)
  }
  const dash = readFileSync('app/dashboard/reports/securityassistant/critical-incident/stats/CiStatsDashboard.tsx', 'utf8')
  for (const m of dash.matchAll(/openDrill\(\s*'([\w-]+)'\s*,\s*'([a-z_]+)'/g)) add(m[1], m[2])
  for (const m of dash.matchAll(/openView\(\s*'([\w-]+)'\s*\)/g)) add(m[1])
  const ins = readFileSync('lib/ci-stats/insights.ts', 'utf8')
  for (const m of ins.matchAll(/view:\s*[`']([\w-]+)(?:\|([a-z_]+)=)?/g)) add(m[1], m[2])
  return { byCard, cards, sites }
}

const ENTRY = scanEntryTrails()

const sig = (keys: CiDrillKey[]) => [...new Set(keys)].sort().join('+')

/** A value the panel would actually carry, so the trail stays plausible. */
function valueFor(k: CiDrillKey): string {
  if (k === 'det') return 'det-a'
  if (k === 'type') return 'Managers Theft'
  if (k === 'area') return 'NCR'
  if (k === 'city') return 'Quezon City'
  if (k === 'region') return 'NCR-1'
  if (k === 'pc') return 'PC-9'
  if (k === 'stage') return 'open'
  if (k === 'risk') return 'red'
  if (k === 'band') return 'serious'
  if (k === 'cctv') return 'outstanding'
  if (k === 'day' || k === 'bucket') return '2026-08-01'
  // A real series name — 'bar' is the flow card's marker, and a junk value would make
  // seriesDrillBasis miss and the trail describe the card's default basis instead.
  if (k === 'bar') return 'new'
  if (k === 'sa') return 'sa-1'
  if (k === 'owner' || k === 'resolver') return 'u-1'
  return '1'
}

/**
 * Every drill key a card can carry: what its own rows emit PLUS what an entry point opens
 * it with. Only the flow card reads the trail (its rows narrow to one series once a `bar`
 * marker is pinned), and every key it can emit is already emitted at level 0, so the walk
 * stays over the card's emitted keys rather than over trails. A row may emit MORE than one
 * key — the flow rows carry a series marker as well as the period.
 */
function drillKeysFor(card: string): CiDrillKey[] {
  const found = new Set<CiDrillKey>(ENTRY.byCard.get(card) ?? [])
  const list = cardList(card, FULL, 'day')
  for (const row of list?.rows ?? []) for (const d of row.drill ? (Array.isArray(row.drill) ? row.drill : [row.drill]) : []) found.add(d.key)
  return [...found]
}

/** Every card the panel can open: the key map plus anything the breadcrumb can title. */
const CARDS = [...new Set([...Object.keys(CI_KEYS_BY_CARD), ...Object.keys(CARD_LABEL)])].sort()
/** The three that read the live board instead, and have empty key lists on purpose. */
const STOCK_CARDS = ['board', 'ages', 'owners']

describe('CiDetailPanel — the partial-response key contract', () => {
  it('covers every card the panel can open', () => {
    // If this drops, the sweep below has gone blind rather than the cards gone clean.
    expect(CARDS.length).toBeGreaterThanOrEqual(34)
    for (const c of ['flow', 'cctv_out', 'filing', 'calendar', ...STOCK_CARDS]) expect(CARDS).toContain(c)
  })

  it('finds the entry trails by scanning source, and has not gone blind', () => {
    expect(ENTRY.sites).toBeGreaterThanOrEqual(15)
    expect(ENTRY.cards.size).toBeGreaterThanOrEqual(12)
    // The calendar cell opens a `day`, not a `bucket` — the whole point of the new key.
    expect([...(ENTRY.byCard.get('calendar') ?? [])]).toEqual(['day'])
    expect([...(ENTRY.byCard.get('area') ?? [])]).toContain('city')
    expect([...(ENTRY.byCard.get('region') ?? [])]).toContain('pc')
    // Insight rules reach cards no card callback does.
    expect(ENTRY.cards).toContain('board')
    expect([...(ENTRY.byCard.get('risk') ?? [])]).toContain('risk')
    expect([...(ENTRY.byCard.get('cctv') ?? [])]).toContain('cctv')
  })

  /**
   * The scanner above already COLLECTED every entry card; nothing asserted they were
   * cards at all. Two insight rules were therefore opening the panel on an id no card
   * has — C2 on `'resolution'` (the `TieredSection` id) and L5 on `'stage'` (a
   * `cardList` branch no card renders). `CARDS` is built from `CI_KEYS_BY_CARD` +
   * `CARD_LABEL`, so neither was ever swept: the drawer opened, titled itself with the
   * raw id, took the silent `{ kind: 'cohort' }` basis default, and for `'resolution'`
   * rendered no list underneath.
   *
   * `InsightView` in lib/ci-stats/insights.ts now makes the first half a compile error.
   * This is the other half, and the one a type cannot state: eight registered cards
   * (`insights`, `crit_period`, `agency`, `guard`, `targets`, `dq`, `exports`,
   * `report`) are real `CiCardId`s with NO list branch, so a rule could still typecheck
   * its way to an empty drawer.
   */
  it('every card an entry point opens can actually be listed', () => {
    // Blindness control: the sweep is only meaningful over a populated scan.
    expect(ENTRY.cards.size).toBeGreaterThanOrEqual(12)
    for (const card of ENTRY.cards) {
      expect(CARDS, `${card} is opened by an entry point but is not a card the panel knows`).toContain(card)
      // The arm that catches `'stage'`: it WAS listable and DID have a key entry, so a
      // listability sweep passes it. What it never had was a declared basis — `ciCardBasis`
      // fell through to `{ kind: 'cohort' }` for it, which is the silent default the
      // registry exists to prevent.
      expect(Object.keys(CI_CARD_BASIS), `${card} is opened by an entry point but declares no basis`).toContain(card)
      expect(CARD_LABEL[card], `${card} is opened by an entry point but has no breadcrumb label`).toBeTruthy()
      const list = STOCK_CARDS.includes(card) ? liveList(card, NOW) : cardList(card, FULL, 'day')
      expect(list, `${card} is opened by an entry point but renders no list`).not.toBeNull()
    }
  })

  for (const card of CARDS) {
    it(`'${card}' reads only what ciKeysForCard asks for`, () => {
      const requested = ciKeysForCard(card)

      // 1. The crash direction: nothing outside `requested` may be touched.
      const strict = watch(requested)
      expect(() => cardList(card, strict.proxy, 'day'), card).not.toThrow()

      // 2. The over-fetch direction. Arm 1 did not throw, so `strict.touched` is the
      //    COMPLETE read set for this card.
      const read = strict.touched
      const extra = requested.filter((k) => !read.has(k) && !HEADER_KEYS.includes(k))
      expect(extra, `${card} asks for a key it never reads`).toEqual([])

      // 3. A stock card must read NOTHING off the period result — that is what makes its
      //    empty key list correct rather than an oversight.
      if (STOCK_CARDS.includes(card)) {
        expect(cardList(card, FULL, 'day'), `${card} must not have a period list`).toBeNull()
        expect(read.size, `${card} read the period result`).toBe(0)
      } else if (CI_KEYS_BY_CARD[card]) {
        // Control: a card whose list is null would pass arm 1 vacuously.
        expect(read.size, `${card} read nothing at all`).toBeGreaterThan(0)
      }
    })
  }

  it('drives the stock cards off the live board, with an explicit unowned row', () => {
    for (const card of ['owners', 'board']) {
      const list = liveList(card, NOW)!
      expect(list, card).toBeTruthy()
      const unowned = list.rows.find((r) => r.label === 'Unassigned')
      // The reviewer's ask: owner breakdowns from LIVE owners with an explicit unowned
      // state, not from by_resolver (which omits owners who have resolved nothing).
      expect(unowned, `${card} must show the unowned pile`).toBeTruthy()
      expect(unowned!.n).toBe(2)
      expect(unowned!.drill, 'the unowned row has no uuid to filter on').toBeUndefined()
      expect(list.rows.find((r) => r.label === 'Reyes')!.drill).toEqual({ key: 'owner', value: 'u-1' })
    }
    const ages = liveList('ages', NOW)!
    expect(ages.rows.map((r) => r.n)).toEqual([2, 1, 1, 1])
    expect(ages.rows.every((r) => r.drill === undefined), 'no age filter exists to drill into').toBe(true)
    expect(liveList('period', NOW), 'a period card has no live list').toBeNull()
  })

  it('lists the outstanding rows own sites, not every site in the window', () => {
    // The reported period-card predicate defect: a card showing 1 opened a drawer of 2.
    const list = cardList('cctv_out', FULL, 'day')!
    expect(list.columns[1]).toBe('Outstanding')
    expect(list.rows.map((r) => [r.label, r.n])).toEqual([['Alpha', 2], ['No site', 1]])
    // `sites` carries a site with no outstanding request; it must not appear here.
    expect(list.rows.map((r) => r.label)).not.toContain('Beta')
  })

  it('drills a calendar cell as a day, and the flow card as three series of periods', () => {
    expect(cardList('calendar', FULL, 'day')!.rows[0].drill).toEqual({ key: 'day', value: '2026-08-01' })
    // All three series, each period carrying its own bar marker — the marker is what
    // re-queries the row on that series' date, so the row's number and the rows behind it
    // are one set. Order is the chart's: New, Resolved, Open at end.
    const flow = cardList('flow', FULL, 'day')!
    expect(flow.columns).toEqual(['Series and period', 'CIs'])
    expect(flow.rows.map((r) => r.n)).toEqual([2, 1, 1, 2, 4, 3])
    expect(flow.rows.map((r) => r.label)).toEqual([
      'New · 1 Aug', 'New · 8 Aug', 'Resolved · 1 Aug', 'Resolved · 8 Aug', 'Open at end · 1 Aug', 'Open at end · 8 Aug',
    ])
    expect(flow.rows[0].drill).toEqual([{ key: 'bar', value: 'new' }, { key: 'bucket', value: '2026-08-01' }])
    expect(flow.rows[4].drill).toEqual([{ key: 'bar', value: 'open' }, { key: 'bucket', value: '2026-08-01' }])
    // Filing lag lists its own buckets — drilling a calendar day from a cohort card would
    // narrow a page-basis window with an incident-basis day.
    expect(cardList('filing', FULL, 'day')!.rows.every((r) => r.drill === undefined)).toBe(true)
  })

  it('narrows the flow list to ONE series once a bar is pinned, and stops at a level', () => {
    // Second level: the series is already pinned by the first marker, so the rows go back
    // to bare periods and carry a bucket step alone — the behaviour #1125 fixed, where a
    // bucket drill may follow a bucket drill and list the DAYS inside the first.
    const pinned = cardList('flow', FULL, 'day', 'incident', [{ key: 'bar', value: 'resolved' }])!
    expect(pinned.columns).toEqual(['Period', 'Resolved'])
    expect(pinned.rows.map((r) => r.n)).toEqual([1, 2])
    // A TRAIL, one step long — lib/ci-stats/flow-bars returns the same shape at every
    // level so the chart bars and these rows can be compared step for step. `asArr` in the
    // panel reads a single drill and a trail alike, so the navigation is unchanged.
    expect(pinned.rows[0].drill).toEqual([{ key: 'bucket', value: '2026-08-01' }])
    // …but "open at end" is a LEVEL at a boundary, not a window, and has NO list at all.
    // Its cohort is the whole unbounded pile with an `open_as_of`; listing "the flow
    // periods of this view" gave one row per bucket of a ten-year window — measured live
    // at 3,651 day rows, with React duplicate-key warnings because "15 Jul" repeats every
    // year. The panel's "Incidents behind this view" table is the payload.
    expect(cardList('flow', FULL, 'day', 'incident', [{ key: 'bar', value: 'open' }])).toBeNull()
  })

  it('always asks for the header keys, even for a card it does not know', () => {
    expect(ciKeysForCard('not-a-card')).toEqual(expect.arrayContaining(HEADER_KEYS))
  })
})

describe('CiDetailPanel — the cohort contract', () => {
  // Deliberately NOT the default basis: on `incident` a card that silently inherits the
  // page basis is indistinguishable from one that declares it.
  const TODAY = '2026-09-11'
  const base = parseCiStatsParams(new URLSearchParams('from=2026-08-01&to=2026-08-31&basis=resolved&city=Makati&risk=red'), TODAY)

  for (const card of CARDS) {
    it(`'${card}' drills the cohort its registry entry declares`, () => {
      const spec = CI_CARD_BASIS[card as keyof typeof CI_CARD_BASIS] ?? { kind: 'cohort' as const }
      const p = cardCohort(base, card, TODAY)
      // Every non-date filter survives, whatever the kind.
      expect(p.city, `${card} dropped a place filter`).toBe('Makati')
      expect(p.risk, `${card} dropped the risk filter`).toEqual(['red'])

      if (spec.kind === 'stock' || (spec.kind === 'flow' && spec.drill === 'stock')) {
        // Unbounded in PRACTICE, but inside what ci_stats accepts — see the range
        // assertion in lib/ci-stats/view.test.ts. A literal 2000..2100 raised
        // `date range too wide` and killed every stock drill on this page.
        expect(diffDaysPHT(p.from, p.to), `${card} asks ci_stats for a range it refuses`).toBeLessThanOrEqual(3660)
        expect(p.to, card).toBe(TODAY)
        expect(p.stage, card).toEqual(['open'])
      } else if (spec.kind === 'work' || spec.kind === 'fixed') {
        expect(p.basis, card).toBe(spec.basis)
        expect(p.from, `${card} must keep the period`).toBe('2026-08-01')
      } else if (spec.kind === 'flow') {
        expect(p.basis, card).toBe(spec.drill)
      } else {
        // cohort / perRow inherit the page.
        expect(p.basis, card).toBe('resolved')
        expect(p.from, card).toBe('2026-08-01')
      }
    })
  }

  it('is not vacuous: the sweep contains all four shapes', () => {
    const kinds = new Set(CARDS.map((c) => (CI_CARD_BASIS[c as keyof typeof CI_CARD_BASIS] ?? { kind: 'cohort' }).kind))
    expect([...kinds].sort()).toEqual(expect.arrayContaining(['cohort', 'fixed', 'flow', 'stock', 'work']))
  })
})

// ---------------------------------------------------------------------------------
// A stage row the card's own cohort cannot express must not be clickable. `delivery` and
// `lag` are pinned to the emailed date, and allowedStages('emailed') is ['emailed'] — a
// 'stage=open' drill under that cohort filtered to nothing and viewParams' empty-set
// fallback then restored every allowed stage, so a row printing "Open · 0" opened the
// card's FULL cohort (58 rows on prod, 2026-09-14).
describe('CiDetailPanel — a stage row only drills to a stage its cohort can express', () => {
  it('on the emailed basis, only Emailed is clickable', () => {
    for (const card of ['delivery', 'lag']) {
      const rows = cardList(card, FULL, 'day', 'emailed')!.rows
      expect(rows.map((r) => [r.label, Boolean(r.drill)])).toEqual([
        ['Open', false], ['Resolved, awaiting email', false], ['Emailed', true],
      ])
    }
  })

  it('on the resolved basis, Resolved and Emailed are', () => {
    const rows = cardList('lag', FULL, 'day', 'resolved')!.rows
    expect(rows.filter((r) => r.drill).map((r) => r.label)).toEqual(['Resolved, awaiting email', 'Emailed'])
  })

  it('on the incident or filed basis every stage stays clickable, as before', () => {
    for (const basis of ['incident', 'filed'] as const) {
      expect(cardList('delivery', FULL, 'day', basis)!.rows.every((r) => r.drill)).toBe(true)
    }
  })
})
