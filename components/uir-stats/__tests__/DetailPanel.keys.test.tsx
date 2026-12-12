// components/uir-stats/__tests__/DetailPanel.keys.test.tsx
/** @vitest-environment jsdom */
//
// THE PARTIAL-RESPONSE CONTRACT, both directions.
//
// DetailPanel fires ONE narrowed uir_stats call per opened drill, asking only for the
// keys that level needs (design D4). `p.keys` is honoured by omission: a key that was
// not asked for is ABSENT from the response, never null — so a card that reads it gets
// `undefined` and `.map()` throws, taking the whole page down (there is no boundary
// above a chart card's render). TypeScript cannot see any of this: the merged result is
// typed as a complete `UirStatsResult`.
//
// Nothing covered this before, which is how three drill levels shipped asking for a key
// they do not read and reading one they did not ask for:
//   hour-dow  + an `hour`            → the WEEKDAY list (`dow`), not `hour_dow`
//   where-area + `area` + `city`     → the SITE list (`sites`), not `by_area_city`
//   where-region + `region` + `pc`   → the SITE list (`sites`), not `by_region_pc`
//
// The test drives the REAL cardList through a recording Proxy, so it cannot drift from
// what the panel actually reads:
//   · a read of a key uirKeysForCard() did not request THROWS (the crash direction);
//   · a requested key the level never touches FAILS the test (the over-fetch direction,
//     which is what makes "just ask for everything" a non-fix — the whole point of the
//     tiered load is that each grouped pass costs real time).
//
// Trails are enumerated rather than listed, from BOTH directions, because neither alone
// is complete:
//   · outward — walk what a card's own rows emit, to a fixpoint, over every subset;
//   · inward  — scan source for the trails a card or insight OPENS the panel with.
// The inward half was added after the 2026-09-11 Codex recheck found three keys that
// only ever arrive from an entry point (`controllable|ctrl`, `by-sa|sa+status`,
// `dq|status`) and so were never exercised by a purely outward walk. HeatmapGrid opening
// `hour-dow` with BOTH `dow` and `hour` in one click, and RegionPcCard opening
// `where-region` on a bare `pc`, are the same shape.
import { readFileSync, readdirSync } from 'node:fs'
import { describe, it, expect, vi } from 'vitest'
import { cardList } from '../DetailPanel'
import { uirKeysForCard, UIR_KEYS_BY_CARD, UIR_RESULT_KEYS, type UirKey } from '@/lib/uir-stats/keys'
import { PERIOD_MODES, DEFAULT_PERIOD_MODE, type PeriodMode } from '@/lib/uir-stats/period-bars'
import { CARD_LABEL, type Drill, type DrillKey } from '@/lib/uir-stats/view'
import type { UirStatsResult } from '@/lib/uir-stats/types'

// The panel imports the page's server actions at module scope; the contract under test
// is pure, so stub them rather than dragging `lib/supabase/server` into jsdom.
vi.mock('@/app/dashboard/reports/securityassistant/uir/stats/actions', () => ({
  getUirStatsAction: vi.fn(),
  getUirStatsRowsAction: vi.fn(),
}))

/** The panel header renders on every card and is always requested. */
const HEADER_KEYS: UirKey[] = ['kpis', 'top_sites']

/**
 * Every key populated with at least one row, so each card's list is non-empty and emits
 * the drills the enumeration walks. Values are shaped, not realistic.
 */
const FULL: UirStatsResult = {
  meta: { from: '2026-08-01', to: '2026-08-31', basis: 'incident', by: 'day', generated_at: '2026-09-01T00:00:00Z', row_count: 4 },
  kpis: {
    total: 4, pending: 1, for_revision: 0, approved: 2, rejected: 1, decided: 3, guards: 2, sites: 2,
    pending_over_7d: 0, oldest_pending_days: 1, turnaround_p50_h: 3, turnaround_p90_h: 9,
    within_24h: 2, with_photo: 3, with_gps: 3, agency_notified: 1, red_blue: 2, red_blue_agency: 1,
  },
  status_split: { pending: 1, for_revision: 0, approved: 2, rejected: 1 },
  headlines: { sa_count: 1, hour_counts: Array<number>(24).fill(0) },
  guard_days: { days: 10, ge2: 2 },
  series_status: [{ bucket: '2026-08-01', status: 'approved', n: 2 }],
  series_risk: [{ bucket: '2026-08-01', risk: 'red', n: 2 }],
  series_type: [{ bucket: '2026-08-01', type: 'Theft', risk: 'red', n: 2 }],
  series_area: [{ bucket: '2026-08-01', area: 'NCR', n: 2 }],
  series_client: [{ bucket: '2026-08-01', client: 'McDonalds', client_id: 'client-mcdo', n: 2 }],
  type_totals: [{ type: 'Theft', risk: 'red', n: 3 }, { type: null, risk: 'none', n: 1 }],
  top_sites: [{ detachment_id: 'det-a', site: 'Alpha', n: 3 }],
  backlog_age: { lt1d: 1, d1_3: 0, d3_7: 0, gt7: 0 },
  turnaround: { buckets: [{ k: 'lt4h', approved: 2, rejected: 1 }] },
  daily: [{ day: '2026-08-01', n: 4, gd: 10, avg7: 1 }],
  pareto: [{ type: 'Theft', risk: 'red', n: 3, cum_share: 0.75 }],
  by_area_city: [
    { area: 'NCR', city: 'Quezon City', detachment_id: 'det-a', site: 'Alpha', n: 3, red_blue: 2, rejected: 1 },
    { area: 'Luzon', city: 'Cavite', detachment_id: 'det-b', site: 'Bravo', n: 1, red_blue: 0, rejected: 0 },
  ],
  by_region_pc: [
    { region: 'NCR-1', pc: 'PC-9', n: 3, red_blue: 2, rejected: 1, sites: 1 },
    { region: null, pc: null, n: 1, red_blue: 0, rejected: 0, sites: 1 },
  ],
  sites: [
    { detachment_id: 'det-a', site: 'Alpha', client: 'McDonalds', area: 'NCR', city: 'Quezon City', n: 3, red_blue: 2, rejected: 1, decided: 3, approved: 2, with_photo: 2, store_side: 1, weighted: 9, median_h: 3, guard_days: 8, guards: 2 },
    { detachment_id: 'det-b', site: 'Bravo', client: 'McDonalds', area: 'Luzon', city: 'Cavite', n: 1, red_blue: 0, rejected: 0, decided: 0, approved: 0, with_photo: 1, store_side: 0, weighted: 1, median_h: null, guard_days: 2, guards: 1 },
  ],
  repeat_issues: [{ detachment_id: 'det-a', site: 'Alpha', type: 'Theft', risk: 'red', n: 3, first: '2026-08-01', last: '2026-08-20', span_days: 19 }],
  controllable_by_type: [{ type: 'Theft', risk: 'red', guard: 1, store: 2, unknown: 0 }],
  dow: [{ dow: 1, n: 2, guard_days: 4 }, { dow: 2, n: 2, guard_days: 6 }],
  hour_dow: [{ dow: 1, hour: 9, n: 2 }, { dow: 2, hour: 14, n: 2 }],
  quality: { total: 4, agency_notified: 1, with_photo: 3, with_gps: 3, filed_within_2h: 2, red_blue: 2, red_blue_agency: 1 },
  markers: { go_lives: [] },
  backlog: { waterfall: { opening: 1, new: 4, approved: 2, rejected: 1, closing: 2, other: 1 }, per_day: [{ day: '2026-08-01', pending: 1 }] },
  rejection_reasons: [{ group: 'Incomplete details', n: 1 }],
  by_sa: [{ sa_id: 'sa-1', sa: 'Dela Cruz', n: 4, pending: 1, approved: 2, rejected: 1, decided: 3, within_24h: 2, sites: 2, median_h: 3, guard_days: 10, guard_days_ge2: 2 }],
  by_reviewer: [],
  guards: {
    most_filed: [{ guard_id: 'g-1', guard_code: 'EW-1', guard: 'Reyes', site: 'Alpha', n: 3, rejected: 1, with_photo: 2, guard_days: 8, per_duty_day: 0.38 }],
    most_rejected: [{ guard_id: 'g-2', guard_code: 'EW-2', guard: 'Santos', site: 'Bravo', n: 1, rejected: 1, with_photo: 1, guard_days: 2, per_duty_day: null }],
    below_2: [],
  },
  data_quality: { total: 4, no_risk: 1, no_gps: 1, gps_measured: 3, gps_far: 1, late_gt24h: 1, future_incident: 0, unlinked_mcdo_sites: 1, unlinked_mcdo_uirs: 1, sites_without_sa: 0, pending_without_sa: 0 },
  streaks: [],
}

const ALL_KEYS = UIR_RESULT_KEYS as readonly UirKey[]

/** Records which top-level keys a call touched; optionally throws on an unrequested one. */
function watch(allowed?: readonly UirKey[]) {
  const touched = new Set<UirKey>()
  const proxy = new Proxy(FULL, {
    get(target, prop, receiver) {
      const k = prop as UirKey
      if (ALL_KEYS.includes(k)) {
        touched.add(k)
        if (allowed && !allowed.includes(k)) {
          // Exactly what the RPC does: the key is not there at all.
          throw new Error(`read of unrequested key '${k}'`)
        }
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  return { proxy, touched }
}

const drillOf = (d: Drill | Drill[]): Drill[] => (Array.isArray(d) ? d : [d])
const sig = (keys: DrillKey[]) => [...new Set(keys)].sort().join('+')

/**
 * ENTRY trails — the drills a card or an insight opens the panel WITH, before the user
 * has clicked anything inside it. Walking outward from an empty trail does not find
 * these, and the Codex recheck of 2026-09-11 caught exactly that hole: three keys reach
 * the panel only from an entry point and were never exercised —
 * `controllable|ctrl` (ControllableCard's stacked bar), `by-sa|sa+status` and
 * `dq|status` (NotableChanges insights). None of them mismatched, but a future ladder
 * keyed on one of them would have slipped through a test claiming to cover every level.
 *
 * Scanned from source rather than hand-listed, so a new entry point is picked up without
 * anyone remembering to add it here. Two shapes:
 *   onDrill('card', [{ key: 'k', … }])   /  onDrill?.('card', […])   — the cards
 *   { card: 'card', drill: [{ key: 'k', … }] }                       — lib/…/insights.ts
 *
 * A regex over source has one failure mode — going blind and reporting nothing — so the
 * counts below are asserted. That is the house pattern from scripts/check-stats-keys.mjs:
 * "the matcher is blind, not the file clean".
 */
function scanEntryTrails(): { byCard: Map<string, Set<DrillKey>>; sites: number } {
  const byCard = new Map<string, Set<DrillKey>>()
  const files = [
    ...readdirSync('components/uir-stats').filter((f) => f.endsWith('.tsx')).map((f) => `components/uir-stats/${f}`),
    'lib/uir-stats/insights.ts',
  ]
  let sites = 0
  const add = (card: string, body: string) => {
    const keys = [...body.matchAll(/key:\s*'([a-z]+)'/g)].map((m) => m[1] as DrillKey)
    if (!keys.length) return
    sites += 1
    const set = byCard.get(card) ?? new Set<DrillKey>()
    for (const k of keys) set.add(k)
    byCard.set(card, set)
  }
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    for (const m of src.matchAll(/onDrill\??\.?\(\s*'([\w-]+)'\s*,\s*\[([^\]]*)\]/g)) add(m[1], m[2])
    for (const m of src.matchAll(/card:\s*'([\w-]+)'\s*,\s*drill:\s*\[([^\]]*)\]/g)) add(m[1], m[2])
  }
  return { byCard, sites }
}

const ENTRY = scanEntryTrails()

/**
 * Every drill key a card can ever carry: what its own rows emit (walked to a fixpoint)
 * PLUS what an entry point opens it with. Both halves are needed — neither finds the
 * other's keys.
 */
function drillKeysFor(card: string): DrillKey[] {
  const found = new Set<DrillKey>(ENTRY.byCard.get(card) ?? [])
  for (let pass = 0; pass < 8; pass++) {
    const before = found.size
    for (const trail of subsets([...found])) {
      for (const mode of modesFor(card)) {
        const list = cardList(card, FULL, 'day', trail, 'incident', mode)
        for (const row of list?.rows ?? []) {
          if (row.drill) for (const d of drillOf(row.drill)) found.add(d.key as DrillKey)
        }
      }
    }
    if (found.size === before) break
  }
  return [...found]
}

/**
 * The splits a card has to be checked under. Only the period card has any: its key list
 * follows the `split` URL param (UIR_PERIOD_MODE_KEYS), so checking the default alone
 * would leave four of its five drawer lists reading blocks nobody proved were fetched.
 */
function modesFor(card: string): readonly PeriodMode[] {
  return card === 'period' ? PERIOD_MODES : [DEFAULT_PERIOD_MODE]
}

/** Every subset of `keys`, as a drill trail. Cards carry at most three distinct keys. */
function subsets(keys: DrillKey[]): Drill[][] {
  const out: Drill[][] = [[]]
  for (const k of keys) {
    for (const t of [...out]) out.push([...t, { key: k, value: valueFor(k) }])
  }
  return out
}

/** A value the panel would actually carry, so `viewParams`-shaped keys stay plausible. */
function valueFor(k: DrillKey): string {
  if (k === 'det') return 'det-a'
  if (k === 'type') return 'Theft'
  if (k === 'area') return 'NCR'
  if (k === 'city') return 'Quezon City'
  if (k === 'region') return 'NCR-1'
  if (k === 'pc') return 'PC-9'
  if (k === 'hour') return '9'
  if (k === 'dow') return '1'
  if (k === 'status') return 'approved'
  if (k === 'risk') return 'red'
  if (k === 'day' || k === 'bucket' || k === 'since') return '2026-08-01'
  if (k === 'bar') return 'filed'
  if (k === 'sa') return 'sa-1'
  if (k === 'guard') return 'g-1'
  return '1'
}

/** Every card the panel can open: the key map plus anything the breadcrumb can title. */
const CARDS = [...new Set([...Object.keys(UIR_KEYS_BY_CARD), ...Object.keys(CARD_LABEL)])].sort()

describe('DetailPanel — the partial-response key contract', () => {
  it('covers every card the panel can open', () => {
    // If this drops, the sweep below has gone blind rather than the cards gone clean.
    expect(CARDS.length).toBeGreaterThanOrEqual(28)
    expect(CARDS).toContain('hour-dow')
    expect(CARDS).toContain('where-area')
    expect(CARDS).toContain('where-region')
  })

  it('finds the entry trails by scanning source, and has not gone blind', () => {
    // The scan's failure mode is silence, so assert it found something on both shapes
    // and, specifically, the three trails the 2026-09-11 recheck showed were unreachable
    // from an outward walk. Losing any of these means the sweep below narrowed without
    // anyone noticing.
    expect(ENTRY.sites).toBeGreaterThanOrEqual(10)
    expect(ENTRY.byCard.size).toBeGreaterThanOrEqual(8)
    expect([...(ENTRY.byCard.get('controllable') ?? [])]).toContain('ctrl')   // ControllableCard's stacked bar
    expect([...(ENTRY.byCard.get('by-sa') ?? [])]).toContain('status')        // the backlog insight
    expect([...(ENTRY.byCard.get('dq') ?? [])]).toContain('status')           // the unassigned insight
    expect([...(ENTRY.byCard.get('dq') ?? [])]).toContain('nosa')             // …and its "no SA" half
    expect([...(ENTRY.byCard.get('repeat') ?? [])].sort()).toEqual(['det', 'since', 'type'])  // the streak insight
    expect([...(ENTRY.byCard.get('hour-dow') ?? [])].sort()).toEqual(['dow', 'hour'])  // HeatmapGrid, one click
    expect([...(ENTRY.byCard.get('where-region') ?? [])]).toContain('pc')     // RegionPcCard, bare pc
  })

  for (const card of CARDS) {
    it(`'${card}' reads only what uirKeysForCard asks for, at every drill level`, () => {
      const trails = subsets(drillKeysFor(card))
      let levelsThatRead = 0
      for (const trail of trails) for (const mode of modesFor(card)) {
        const requested = uirKeysForCard(card, trail, mode)
        const where = `${card}${card === 'period' ? ` [${mode}]` : ''}${trail.length ? ` · ${sig(trail.map((d) => d.key as DrillKey))}` : ' (top level)'}`

        // 1. The crash direction: nothing outside `requested` may be touched.
        const strict = watch(requested)
        expect(() => cardList(card, strict.proxy, 'day', trail, 'incident', mode), where).not.toThrow()

        // 2. The over-fetch direction. Arm 1 did not throw, so `strict.touched` is the
        //    COMPLETE read set for this level. `sites` is also the breadcrumb's source
        //    for a site NAME, so it is legitimately extra once the trail carries a `det`.
        const read = strict.touched
        const extra = requested.filter((k) => !read.has(k) && !HEADER_KEYS.includes(k) && !(k === 'sites' && trail.some((d) => d.key === 'det')))
        expect(extra, `${where} asks for a key it never reads`).toEqual([])
        if (read.size > 0) levelsThatRead += 1
      }
      // Control: a card whose list is null at every level would pass arm 1 vacuously.
      if (UIR_KEYS_BY_CARD[card]) expect(levelsThatRead, `${card} read nothing at any level`).toBeGreaterThan(0)
    })
  }

  it('adds `sites` for the breadcrumb whenever the trail names a detachment', () => {
    expect(uirKeysForCard('types', [{ key: 'det' } as Drill])).toContain('sites')
  })

  it('always asks for the header keys, even for a card it does not know', () => {
    expect(uirKeysForCard('not-a-card', [])).toEqual(expect.arrayContaining(HEADER_KEYS))
  })
})

// ---------------------------------------------------------------------------------
// The waterfall's three MOVEMENT bars are mutually exclusive claims about one card, and
// seriesDrillHit resolves the FIRST match in TRAIL order — so a trail of
// [bar=filed, status=approved] would answer 'submitted' and bring back the wrong rows.
// The list must therefore stop offering ALL THREE once any one of them is in the trail,
// not just guard each against its own key.
describe('DetailPanel — the waterfall offers one bar, once', () => {
  const rowsFor = (drill: Drill[]) => cardList('waterfall', FULL, 'day', drill)!.rows
  const drillable = (drill: Drill[]) => rowsFor(drill).filter((r) => r.drill).map((r) => r.label)

  it('offers exactly the three movement bars, and never the two stocks', () => {
    expect(drillable([])).toEqual(['Filed in period', 'Approved', 'Rejected'])
    // Opening and Closing stay non-clickable — that is the ruling, not an oversight.
    const all = rowsFor([]).map((r) => r.label)
    expect(all).toContain('Opening backlog')
    expect(all).toContain('Closing backlog')
    for (const label of ['Opening backlog', 'Closing backlog']) {
      expect(rowsFor([]).find((r) => r.label === label)!.drill).toBeUndefined()
    }
  })

  it('offers none of the three once ANY one of them is in the trail', () => {
    expect(drillable([{ key: 'bar', value: 'filed' }])).toEqual([])
    expect(drillable([{ key: 'status', value: 'approved' }])).toEqual([])
    expect(drillable([{ key: 'status', value: 'rejected' }])).toEqual([])
  })
})
