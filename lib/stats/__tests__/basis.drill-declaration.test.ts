import { describe, it, expect } from 'vitest'
import {
  declareBasis, declareDrillBasis, isStockSpec, seriesDrillBasis, seriesDrillHit,
  BASIS_NOUN, DEFAULT_BASIS, type BasisSpec, type DateBasis,
} from '../basis'
import { UIR_CARD_BASIS, UIR_CARD_IDS } from '@/lib/uir-stats/basis'
import { CI_CARD_BASIS, CI_CARD_IDS } from '@/lib/ci-stats/basis'
import { cardCohort as uirCardCohort } from '@/lib/uir-stats/view'
import { cardCohort as ciCardCohort } from '@/lib/ci-stats/view'
import { parseUirStatsParams } from '@/lib/uir-stats/params'
import { parseCiStatsParams } from '@/lib/ci-stats/params'

const TODAY = '2026-09-14'

/**
 * THE POINT OF THIS FILE. `declareDrillBasis` and `cardCohort` are two separate ladders of
 * if-statements that must reach the same answer — one writes the sentence the reader sees
 * under the breadcrumb, the other builds the query the rows come from. Nothing but this
 * test holds them together, and a panel that SAYS "counted by the date the report was
 * approved or rejected" while querying `submitted` is worse than one that says nothing:
 * it is a wrong answer with a confident label on it.
 *
 * So rather than assert sentences against hardcoded strings, every case below maps the
 * sentence BACK to a basis (via the exported `BASIS_NOUN`) and compares it to the basis
 * `cardCohort` actually produced, card by card, on both dashboards.
 */
function basisNamedIn(line: string): DateBasis | null {
  const hits = (Object.entries(BASIS_NOUN) as [DateBasis, string][]).filter(([, noun]) => line.includes(noun))
  // 'the date the report was submitted' is not a substring of any other noun, and vice
  // versa — if that ever stops being true this returns null and the caller fails loudly
  // rather than silently picking one.
  return hits.length === 1 ? hits[0][0] : null
}

/** Every trail worth asking about for a card: the whole card, plus each of its bars. */
function trailsFor(spec: BasisSpec): { key: string; value: string }[][] {
  const out: { key: string; value: string }[][] = [[]]
  if (spec.kind === 'flow' && spec.seriesDrill) for (const sd of spec.seriesDrill) out.push([{ key: sd.key, value: sd.value }])
  return out
}

describe('the drill panel always declares a basis', () => {
  it('never returns an empty line, for any card on either dashboard', () => {
    for (const spec of [...Object.values(UIR_CARD_BASIS), ...Object.values(CI_CARD_BASIS)]) {
      for (const trail of trailsFor(spec)) {
        for (const page of ['incident', 'submitted', 'decided'] as DateBasis[]) {
          const line = declareDrillBasis(spec, trail, page)
          expect(line.length, `${spec.kind} / ${JSON.stringify(trail)}`).toBeGreaterThan(20)
        }
      }
    }
  })

  it('has not gone blind: the sweep covers every declared card', () => {
    expect(UIR_CARD_IDS.length).toBeGreaterThanOrEqual(28)
    expect(CI_CARD_IDS.length).toBeGreaterThanOrEqual(39)
    expect(basisNamedIn(BASIS_NOUN.decided)).toBe('decided')
    expect(basisNamedIn('nothing in here names a date')).toBeNull()
  })
})

describe('what the panel SAYS is what cardCohort QUERIED — UIR', () => {
  const base = parseUirStatsParams(new URLSearchParams('from=2026-08-16&to=2026-09-14'), TODAY)

  for (const card of UIR_CARD_IDS) {
    const spec = UIR_CARD_BASIS[card]
    for (const trail of trailsFor(spec)) {
      const what = trail.length ? `${card} · ${trail[0].key}=${trail[0].value}` : card
      it(`'${what}' names the date it queried on`, () => {
        const p = uirCardCohort(base, card, trail as never)
        const line = declareDrillBasis(spec, trail, DEFAULT_BASIS)
        const series = seriesDrillBasis(spec, trail)
        if (series === 'stock' || (series === null && isStockSpec(spec))) {
          // A stock says so instead of naming a date, and cardCohort must actually have
          // dropped the window rather than merely changed the column.
          expect(line).toContain('open as of now')
          expect(p.from).toBe('2000-01-01')
          return
        }
        expect(basisNamedIn(line), line).toBe(p.basis)
      })
    }
  }
})

describe('what the panel SAYS is what cardCohort QUERIED — Critical Incident', () => {
  const base = parseCiStatsParams(new URLSearchParams('from=2026-08-16&to=2026-09-14'), TODAY)

  for (const card of CI_CARD_IDS) {
    const spec = CI_CARD_BASIS[card]
    for (const trail of trailsFor(spec)) {
      const what = trail.length ? `${card} · ${trail[0].key}=${trail[0].value}` : card
      it(`'${what}' names the date it queried on`, () => {
        const p = ciCardCohort(base, card, TODAY, trail as never)
        const line = declareDrillBasis(spec, trail, DEFAULT_BASIS)
        const series = seriesDrillBasis(spec, trail)
        // A stock SERIES is a level at a past boundary, not the live board — the two must
        // not borrow each other's sentence, and cardCohort must not narrow it to
        // currently-open (a case open at that boundary and resolved since is one the bar
        // counted).
        const hit = seriesDrillHit(spec, trail)
        // ...and a LIVE stock series is neither of those: the lag card's "Awaiting email"
        // is the pile as it stands now, so it says so, anchors on today, and narrows to
        // its own stage — "resolved" being literally "resolved, awaiting email" here.
        if (series === 'stock' && hit?.asOfNow) {
          expect(line).toContain('as it stands now')
          expect(line).not.toContain('level at the end of each period')
          expect(p.basis).toBe('filed')
          expect(p.to).toBe(TODAY)
          expect(p.from < '2020-01-01').toBe(true)
          expect(p.openAsOf).toBeNull()
          expect(p.stage).toEqual(['resolved'])
          return
        }
        if (series === 'stock') {
          expect(line).toContain('level at the end of each period')
          expect(line).not.toContain('open as of now')
          expect(p.basis).toBe('filed')
          expect(p.stage).toEqual(['open', 'resolved', 'emailed'])
          expect(p.openAsOf).toBeNull()
          expect(p.from < '2020-01-01').toBe(true)
          return
        }
        if (series === null && isStockSpec(spec)) {
          expect(line).toContain('open as of now')
          // #1130: the stock window is the widest ci_stats accepts, anchored on today —
          // not a literal 2000..2100, which raised `date range too wide`.
          expect(p.to).toBe(TODAY)
          expect(p.from < '2020-01-01').toBe(true)
          return
        }
        // `perRow` is the one kind with no single cohort; its rows name their own dates
        // and cardCohort leaves the page alone.
        if (spec.kind === 'perRow') return
        expect(basisNamedIn(line), line).toBe(p.basis)
      })
    }
  }
})

describe('neither dashboard borrows the other one vocabulary', () => {
  it('no UIR card mentions the stage filter, on its face, twin or drill line', () => {
    // "the stage filter" was hardcoded in declareBasis' flow branch — CI's vocabulary —
    // and was printing on the UIR waterfall's table-twin caption and its sr-only summary.
    // UIR has no stages; it has statuses.
    for (const card of UIR_CARD_IDS) {
      const spec = UIR_CARD_BASIS[card]
      const d = declareBasis(spec, DEFAULT_BASIS)
      expect(`${d.face ?? ''} ${d.sentence}`, card).not.toContain('stage')
      for (const trail of trailsFor(spec)) expect(declareDrillBasis(spec, trail, DEFAULT_BASIS), card).not.toContain('stage')
    }
  })

  it('no CI card mentions the status filter', () => {
    for (const card of CI_CARD_IDS) {
      const spec = CI_CARD_BASIS[card]
      const d = declareBasis(spec, DEFAULT_BASIS)
      expect(`${d.face ?? ''} ${d.sentence}`, card).not.toContain('status filter')
    }
  })
})
