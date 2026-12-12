import { describe, it, expect } from 'vitest'
import { narrowDarContextToCoverage } from './dar-coverage-narrow'
import type { DarContext } from './dar-context'
import { buildDarBlock, type SoundoffSession } from './dar-source'

const sess = (det: string, guard: string, date: string, over: Partial<SoundoffSession> = {}): SoundoffSession => ({
  guardId: guard, guardName: `Guard ${guard}`, workDate: date, detachmentId: det,
  startAt: `${date}T00:00:00Z`, endAt: `${date}T10:00:00Z`, hours: 10, isDayOff: false,
  darClaims: 0, darEntryId: null, darDetachmentId: null, darDrafts: 0, ...over,
})
const DATES = ['2026-10-09', '2026-10-10', '2026-10-11']
const resolution = { choice: 'keep_dar' as const, resolvedAt: '2026-10-12T00:00:00Z', resolvedByName: 'x', note: null,
  dar: { status: 'present', timeIn: null, timeOut: null, hours: 10 }, soundoff: { startAt: null, endAt: null, isDayOff: false, hours: 10 } }

// d-cov: reached through coverage alone (covered 10-10 only). d-own: the viewer's own store.
const ctx = (): DarContext => ({
  ownedByDet: new Map([['d-cov', new Set(DATES)], ['d-own', new Set(DATES)]]),
  ownsFromByDet: new Map([['d-cov', '2026-10-01'], ['d-own', '2026-10-01']]),
  sessionsByDet: new Map([
    ['d-cov', DATES.map((d) => sess('d-cov', 'g1', d))],
    ['d-own', DATES.map((d) => sess('d-own', 'g2', d))],
  ]),
  resolutionsByKey: new Map([
    ['d-cov|g1|2026-10-09', [resolution]], ['d-cov|g1|2026-10-10', [resolution]], ['d-own|g2|2026-10-09', [resolution]],
  ]),
  error: null,
})
const coverageOnly = { ids: ['d-cov'], windows: [{ detachmentId: 'd-cov', from: '2026-10-10', until: '2026-10-10' }] }

describe('narrowDarContextToCoverage', () => {
  it('no coverage-only stores: the context is returned untouched', () => {
    const c = ctx()
    expect(narrowDarContextToCoverage(c, undefined)).toBe(c)
    expect(narrowDarContextToCoverage(c, { ids: [], windows: [] })).toBe(c)
  })

  it('a coverage-only store keeps only its covered date: owned dates, sessions and resolutions', () => {
    const n = narrowDarContextToCoverage(ctx(), coverageOnly)
    expect([...n.ownedByDet.get('d-cov')!]).toEqual(['2026-10-10'])
    expect(n.sessionsByDet.get('d-cov')!.map((s) => s.workDate)).toEqual(['2026-10-10'])
    expect([...n.resolutionsByKey.keys()].filter((k) => k.startsWith('d-cov'))).toEqual(['d-cov|g1|2026-10-10'])
  })

  it('an own store keeps the whole period', () => {
    const n = narrowDarContextToCoverage(ctx(), coverageOnly)
    expect([...n.ownedByDet.get('d-own')!]).toEqual(DATES)
    expect(n.sessionsByDet.get('d-own')).toHaveLength(3)
    expect(n.resolutionsByKey.has('d-own|g2|2026-10-09')).toBe(true)
  })

  it('a coverage-only store with no covered date in the period vanishes from the context', () => {
    const n = narrowDarContextToCoverage(ctx(), { ids: ['d-cov'], windows: [{ detachmentId: 'd-cov', from: '2026-09-01', until: '2026-09-02' }] })
    expect(n.ownedByDet.has('d-cov')).toBe(false)
    expect(n.sessionsByDet.has('d-cov')).toBe(false)
    expect(n.ownsFromByDet.has('d-cov')).toBe(false)
    expect(n.ownedByDet.has('d-own')).toBe(true)
  })

  it('a window on ANOTHER store does not open this one', () => {
    const n = narrowDarContextToCoverage(ctx(), { ids: ['d-cov'], windows: [{ detachmentId: 'd-own', from: '2026-10-01', until: '2026-10-31' }] })
    expect(n.sessionsByDet.has('d-cov')).toBe(false)
  })

  it('buildDarBlock on the narrowed context lists no missing / duplicate / suggestion entry for uncovered dates', () => {
    const c = ctx()
    // Make 10-09 a duplicate claim and 10-11 a plain missing one, on the covered-only store.
    c.sessionsByDet.set('d-cov', [
      sess('d-cov', 'g1', '2026-10-09', { darClaims: 2 }), sess('d-cov', 'g1', '2026-10-10'), sess('d-cov', 'g1', '2026-10-11'),
    ])
    const build = (x: DarContext) => buildDarBlock({
      detachmentId: 'd-cov', ownsFrom: x.ownsFromByDet.get('d-cov') ?? null, ownedDates: x.ownedByDet.get('d-cov') ?? new Set(),
      amendableDates: new Set(), dates: DATES, today: '2026-10-12',
      cells: new Map([['g1', new Map()]]), sessions: x.sessionsByDet.get('d-cov') ?? [], resolutions: x.resolutionsByKey,
    }).block
    const full = build(c)!
    expect(full.duplicates.map((d) => d.date)).toEqual(['2026-10-09'])
    expect(full.missing[0].dates.map((d) => d.date)).toEqual(['2026-10-10', '2026-10-11'])

    const narrowed = build(narrowDarContextToCoverage(c, coverageOnly))!
    expect(narrowed.duplicates).toEqual([])
    expect(narrowed.missing[0].dates.map((d) => d.date)).toEqual(['2026-10-10'])
    expect(Object.keys(narrowed.suggestions.g1 ?? {})).toEqual(['2026-10-10'])
    expect(Object.keys(narrowed.ownedDates)).toEqual(['2026-10-10'])
  })
})
