import { describe, it, expect } from 'vitest'
import {
  declareBasis, basisRowLabel, drillBasis, isStockSpec, stockIgnores,
  DEFAULT_BASIS, BASIS_PHRASE, DATE_BASES, type BasisSpec,
} from './basis'
import { CI_CARD_BASIS, ciTargetRowBasis, CI_CARD_IDS, CI_TARGET_ROW_BASIS } from '@/lib/ci-stats/basis'
import { UIR_CARD_BASIS, UIR_CARD_IDS } from '@/lib/uir-stats/basis'
import { CARD_LABEL as CI_CARD_LABEL } from '@/lib/ci-stats/view'
import { CARD_LABEL as UIR_CARD_LABEL } from '@/lib/uir-stats/view'

describe('declareBasis', () => {
  it('leaves the card face clean for a cohort card on the dashboard default', () => {
    const d = declareBasis({ kind: 'cohort' }, DEFAULT_BASIS)
    expect(d.face).toBeNull()
    // ...but the accessible text and the table caption still say it, so the choice is
    // never silent to a screen reader or a table-twin reader.
    expect(d.sentence).toContain('the date the incident happened')
    expect(d.sentence).toContain('default basis')
  })

  it('puts a cohort card on the face the moment the page basis is not the default', () => {
    const d = declareBasis({ kind: 'cohort' }, 'resolved')
    expect(d.face).toBe('by date resolved')
    expect(d.sentence).toContain('basis selected for this page')
  })

  it('always declares a work card, and says it is staff work', () => {
    const d = declareBasis({ kind: 'work', basis: 'resolved' }, 'incident')
    expect(d.face).toBe('by date resolved')
    expect(d.sentence).toContain('Measures staff work')
    expect(d.sentence).toContain('whatever basis the page is set to')
  })

  it('declares a fixed card only when it disagrees with the page, but always in the sentence', () => {
    expect(declareBasis({ kind: 'fixed', basis: 'incident' }, 'incident').face).toBeNull()
    expect(declareBasis({ kind: 'fixed', basis: 'incident' }, 'resolved').face).toBe('by date of incident')
    expect(declareBasis({ kind: 'fixed', basis: 'incident' }, 'incident').sentence).toContain('Always counted by')
  })

  it('names every series of a flow card, and flags the stock caveat', () => {
    const d = declareBasis({
      kind: 'flow',
      series: [{ label: 'New', basis: 'filed' }, { label: 'Resolved', basis: 'resolved' }, { label: 'Open at end', basis: 'stock' }],
      drill: 'filed',
    }, 'incident')
    expect(d.face).toBe('new: by date filed · resolved: by date resolved · open at end: stock')
    expect(d.sentence).toContain('new by date filed')
    expect(d.sentence).toContain('open at end is a stock at the end of each period')
    expect(d.sentence).toContain('except the date window and the stage filter')
  })

  it('omits the stock caveat from a flow card with no stock series', () => {
    const d = declareBasis({ kind: 'flow', series: [{ label: 'In', basis: 'filed' }], drill: 'filed' }, 'incident')
    expect(d.sentence).not.toContain('except the date window')
  })

  it('says a stock has no date window, and names anything else it ignores', () => {
    const d = declareBasis({ kind: 'stock', ignores: 'the stage filter' }, 'incident')
    expect(d.face).toBe('as of now · date filters do not apply')
    expect(d.sentence).toContain('Every filter applies except the date window and the stage filter')
    expect(declareBasis({ kind: 'stock' }, 'incident').sentence).toContain('except the date window.')
  })

  it('points a perRow card at its own rows', () => {
    const d = declareBasis({ kind: 'perRow' }, 'incident')
    expect(d.face).toBe('each row names its own date')
    expect(d.sentence).toContain('Basis column')
  })

  it('never returns a null sentence, for any spec on any page basis', () => {
    const specs: BasisSpec[] = [
      { kind: 'cohort' }, { kind: 'fixed', basis: 'incident' }, { kind: 'work', basis: 'emailed' },
      { kind: 'flow', series: [{ label: 'X', basis: 'stock' }], drill: 'stock' },
      { kind: 'stock' }, { kind: 'perRow' },
    ]
    for (const s of specs) for (const b of DATE_BASES) {
      expect(declareBasis(s, b).sentence.length).toBeGreaterThan(20)
    }
  })
})

describe('drillBasis / isStockSpec', () => {
  it('carries a work or fixed card its own date, and leaves a cohort card on the page basis', () => {
    expect(drillBasis({ kind: 'work', basis: 'resolved' })).toBe('resolved')
    expect(drillBasis({ kind: 'fixed', basis: 'incident' })).toBe('incident')
    expect(drillBasis({ kind: 'cohort' })).toBeNull()
  })

  it('takes a flow card drill from the registry, not from its series list', () => {
    // The series are filed + resolved + stock; the drill is an explicit decision.
    expect(drillBasis({ kind: 'flow', series: [{ label: 'a', basis: 'resolved' }], drill: 'filed' })).toBe('filed')
    expect(drillBasis({ kind: 'flow', series: [{ label: 'a', basis: 'stock' }], drill: 'stock' })).toBeNull()
  })

  it('treats a stock-drilling flow card as a stock', () => {
    expect(isStockSpec({ kind: 'stock' })).toBe(true)
    expect(isStockSpec({ kind: 'flow', series: [{ label: 'a', basis: 'stock' }], drill: 'stock' })).toBe(true)
    expect(isStockSpec({ kind: 'flow', series: [{ label: 'a', basis: 'filed' }], drill: 'filed' })).toBe(false)
    expect(isStockSpec({ kind: 'cohort' })).toBe(false)
    expect(stockIgnores({ kind: 'stock', ignores: 'x' })).toBe('x')
    expect(stockIgnores({ kind: 'cohort' })).toBeUndefined()
  })
})

describe('basisRowLabel', () => {
  it('drops the leading "by" so it reads as a column cell', () => {
    expect(basisRowLabel('resolved')).toBe('date resolved')
    expect(basisRowLabel('incident')).toBe('date of incident')
  })
})

describe('the registries are complete', () => {
  // The mechanical half of "no card may pick a basis silently": a card id in the
  // dashboard's own label map with no registry entry would declare nothing.
  it('declares a basis for every CI card the breadcrumb can name', () => {
    const missing = Object.keys(CI_CARD_LABEL).filter((id) => !(id in CI_CARD_BASIS))
    expect(missing).toEqual([])
  })

  it('declares a basis for every UIR card the breadcrumb can name', () => {
    const missing = Object.keys(UIR_CARD_LABEL).filter((id) => !(id in UIR_CARD_BASIS))
    expect(missing).toEqual([])
  })

  it('has no registry entry for a card id that does not exist', () => {
    // Guards the other direction: a renamed card leaves a dead entry behind, and the
    // dead entry is what a later session copies.
    const ciExtra = CI_CARD_IDS.filter((id) => !(id in CI_CARD_LABEL)
      // These render through ChartCard but are never a drill target, so they have no
      // breadcrumb label. They still declare a basis, which is the point.
      && !['insights', 'pareto', 'crit_period', 'exports', 'report'].includes(id))
    expect(ciExtra).toEqual([])
    const uirExtra = UIR_CARD_IDS.filter((id) => !(id in UIR_CARD_LABEL))
    expect(uirExtra).toEqual([])
  })

  it('uses only bases the shared vocabulary knows', () => {
    const bases = new Set<string>(DATE_BASES)
    for (const spec of [...Object.values(CI_CARD_BASIS), ...Object.values(UIR_CARD_BASIS)]) {
      if (spec.kind === 'work' || spec.kind === 'fixed') expect(bases.has(spec.basis)).toBe(true)
      if (spec.kind === 'flow') {
        expect(spec.series.length).toBeGreaterThan(0)
        for (const s of spec.series) if (s.basis !== 'stock') expect(bases.has(s.basis)).toBe(true)
        if (spec.drill !== 'stock') expect(bases.has(spec.drill)).toBe(true)
      }
    }
    // A targets row names either a fixed basis or 'cohort' (the page's). Both must
    // resolve to a real phrase, which is what the row label, the twin's "Counted by"
    // column and the accessible summary all print.
    for (const row of Object.values(CI_TARGET_ROW_BASIS)) {
      for (const page of DATE_BASES) expect(BASIS_PHRASE[ciTargetRowBasis(row, page)]).toBeTruthy()
    }
  })

  it('keeps the ruling: the three stock cards on CI are the "Right now" ones, and the When cards are incident-pinned', () => {
    for (const id of ['board', 'owners', 'ages'] as const) expect(CI_CARD_BASIS[id].kind).toBe('stock')
    for (const id of ['calendar', 'hours', 'dow'] as const) expect(CI_CARD_BASIS[id]).toEqual({ kind: 'fixed', basis: 'incident' })
    // The asymmetry is now CLOSED for the two cards that had it. uir_stats grew an
    // incident-basis `inc_w` pass and an `agg_inc` materialised twin carrying the 24
    // hourly counters and the total they are asserted against, so these declarations are
    // true rather than aspirational (20260914110000_uir_stats_when_cards_incident_pinned).
    for (const id of ['hour-dow', 'dow'] as const) expect(UIR_CARD_BASIS[id]).toEqual({ kind: 'fixed', basis: 'incident' })
    // ...but UIR's `calendar` is deliberately still a cohort card, and that asymmetry with
    // CI's is real: it reads `daily`, which buckets by basis_day, so its membership and
    // its placement are the same date and it never had the mixture. Asserted so that
    // "make it match CI" cannot be done without reading why.
    expect(UIR_CARD_BASIS.calendar).toEqual({ kind: 'cohort' })
    // The cards the ruling names as staff work.
    expect(CI_CARD_BASIS.ttr).toEqual({ kind: 'work', basis: 'resolved' })
    expect(CI_CARD_BASIS.delivery).toEqual({ kind: 'work', basis: 'emailed' })
    expect(UIR_CARD_BASIS.turnaround).toEqual({ kind: 'work', basis: 'decided' })
    // ...and the default really is the default.
    expect(CI_CARD_BASIS.period).toEqual({ kind: 'cohort' })
    expect(DEFAULT_BASIS).toBe('incident')
  })
})
