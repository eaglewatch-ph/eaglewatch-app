import { describe, it, expect } from 'vitest'
import {
  projectBacklog,
  MIN_TREND_POINTS,
  MIN_TREND_SPAN_DAYS,
  type BacklogPoint,
} from './backlog-trend'

const pts = (...xs: [string, number][]): BacklogPoint[] =>
  xs.map(([date, total]) => ({ date, total }))

describe('projectBacklog', () => {
  it('returns null with fewer than two points (nothing to fit)', () => {
    expect(projectBacklog(pts(['2026-06-01', 900]))).toBeNull()
    expect(projectBacklog([])).toBeNull()
  })

  it('projects a clearance date for a shrinking backlog', () => {
    // 900 -> 800 -> 700 over 60 days = -100 per 30 days. From 700 on 07-31
    // it takes 210 more days to reach 0 => 2027-02-26.
    const r = projectBacklog(pts(['2026-06-01', 900], ['2026-07-01', 800], ['2026-07-31', 700]))!
    expect(r.verdict).toBe('clears')
    expect(r.shrinking).toBe(true)
    expect(r.perDay).toBeCloseTo(-3.333, 2)
    expect(r.clearsOn).toBe('2027-02-26')
    expect(r.label).toBe('At the current pace, the expired backlog clears ~February 2027')
  })

  it('reports a non-shrinking backlog instead of a date', () => {
    const r = projectBacklog(pts(['2026-06-01', 700], ['2026-07-01', 800], ['2026-07-31', 900]))!
    expect(r.verdict).toBe('not-shrinking')
    expect(r.shrinking).toBe(false)
    expect(r.clearsOn).toBeNull()
    expect(r.label).toBe('Backlog is not shrinking — at the current pace it will not clear')
  })

  it('treats a perfectly flat trend as not shrinking', () => {
    const r = projectBacklog(pts(['2026-06-01', 800], ['2026-07-01', 800], ['2026-07-31', 800]))!
    expect(r.verdict).toBe('not-shrinking')
    expect(r.shrinking).toBe(false)
    expect(r.perDay).toBe(0)
  })

  it('emits projected points that start at the last actual value and reach zero', () => {
    const r = projectBacklog(pts(['2026-06-01', 900], ['2026-07-01', 800], ['2026-07-31', 700]))!
    expect(r.projected[0]).toBe(700)
    expect(r.projected[r.projected.length - 1]).toBe(0)
    expect(r.projected.length).toBeGreaterThan(1)
  })

  it('ignores duplicate-dated points that would divide by zero', () => {
    const r = projectBacklog(pts(['2026-06-01', 900], ['2026-06-01', 850]))
    expect(r).toBeNull()
  })

  // A one-week window cannot support a claim about a months-away clearance
  // date. The Overview showed "Backlog is not shrinking" off 3 imports across
  // 7 days while the capacity planner said it was shrinking — the fix is to
  // withhold the verdict, not to reword it.
  describe('window gate', () => {
    it('withholds the verdict when the imports span too short a window', () => {
      const r = projectBacklog(pts(['2026-08-04', 880], ['2026-08-07', 900], ['2026-08-11', 910]))!
      expect(r.verdict).toBe('too-early')
      expect(r.shrinking).toBe(false)
      expect(r.clearsOn).toBeNull()
      expect(r.projected).toEqual([])
      expect(r.label).toBe(
        'Too early to call a trend — 3 imports across 7 days. ' +
          'A projection needs 3+ imports on separate dates spanning 28+ days.',
      )
    })

    it('withholds it symmetrically for a short-window DOWNWARD run', () => {
      // Falling fast over a week must not produce a clearance date either.
      const r = projectBacklog(pts(['2026-08-04', 910], ['2026-08-07', 850], ['2026-08-11', 800]))!
      expect(r.verdict).toBe('too-early')
      expect(r.clearsOn).toBeNull()
      expect(r.projected).toEqual([])
    })

    it('counts distinct dates, not rows — repeated dates add no trend information', () => {
      // The live shape as of 2026-08-11: 3 committed imports, but two share
      // 07-23, so the fit really only has two x-positions to work with.
      const r = projectBacklog(pts(['2026-07-16', 5181], ['2026-07-23', 5069], ['2026-07-23', 5900]))!
      expect(r.distinctDates).toBe(2)
      expect(r.verdict).toBe('too-early')
      expect(r.label).toBe(
        'Too early to call a trend — 3 imports across 7 days (2 distinct dates). ' +
          'A projection needs 3+ imports on separate dates spanning 28+ days.',
      )
    })

    it('withholds it when repeated dates leave too few positions despite a long span', () => {
      // 4 imports over 90 days would clear both thresholds on a row count —
      // but they land on 2 dates, so there is still only one segment to fit.
      const r = projectBacklog(pts(
        ['2026-05-01', 900], ['2026-05-01', 910],
        ['2026-07-30', 700], ['2026-07-30', 690],
      ))!
      expect(r.distinctDates).toBe(2)
      expect(r.verdict).toBe('too-early')
      expect(r.clearsOn).toBeNull()
    })

    it('withholds it when a long span carries too few imports', () => {
      const r = projectBacklog(pts(['2026-05-01', 900], ['2026-07-30', 700]))!
      expect(r.verdict).toBe('too-early')
      expect(r.clearsOn).toBeNull()
      expect(r.label).toBe(
        'Too early to call a trend — 2 imports across 90 days. ' +
          'A projection needs 3+ imports on separate dates spanning 28+ days.',
      )
    })

    it('states the verdict once both thresholds are exactly met', () => {
      // 3 imports, first -> last is exactly 28 days.
      const r = projectBacklog(pts(['2026-06-01', 900], ['2026-06-15', 850], ['2026-06-29', 800]))!
      expect(r.verdict).toBe('clears')
      expect(r.shrinking).toBe(true)
      expect(r.clearsOn).not.toBeNull()
    })

    it('reports the observed window so callers can explain the suppression', () => {
      const r = projectBacklog(pts(['2026-08-04', 880], ['2026-08-07', 900], ['2026-08-11', 910]))!
      expect(r.spanDays).toBe(7)
      expect(r.pointCount).toBe(3)
      expect(MIN_TREND_POINTS).toBe(3)
      expect(MIN_TREND_SPAN_DAYS).toBe(28)
    })
  })

  describe('same-date points', () => {
    // Two imports can carry one file_date, and the Overview hands them over
    // newest-first — a date-only sort is stable, so the pair stayed reversed
    // and the dashed line started from the wrong "last actual" value.
    const tail = (importedAt: string, total: number): BacklogPoint =>
      ({ date: '2026-06-29', total, importedAt })

    it('anchors the projection on the newest import of the final date', () => {
      const r = projectBacklog([
        tail('2026-07-01T02:00:00.000Z', 800),
        tail('2026-06-30T02:00:00.000Z', 830),
        ...pts(['2026-06-15', 850], ['2026-06-01', 900]),
      ])!
      expect(r.verdict).toBe('clears')
      expect(r.projected[0]).toBe(800)
    })

    it('orders by imported_at only within a date, never across dates', () => {
      const r = projectBacklog([
        { date: '2026-06-29', total: 800, importedAt: '2026-06-30T02:00:00.000Z' },
        // Committed later than the 06-29 list, but describes an earlier day.
        { date: '2026-06-01', total: 900, importedAt: '2026-07-05T02:00:00.000Z' },
        { date: '2026-06-15', total: 850, importedAt: '2026-06-16T02:00:00.000Z' },
      ])!
      expect(r.spanDays).toBe(28)
      expect(r.projected[0]).toBe(800)
    })

    it('is unchanged when no point carries an imported_at', () => {
      const r = projectBacklog(pts(['2026-06-01', 900], ['2026-06-15', 850], ['2026-06-29', 800]))!
      expect(r.verdict).toBe('clears')
      expect(r.projected[0]).toBe(800)
    })
  })

  it('produces the same projection regardless of input order', () => {
    const sortedInput = pts(['2026-06-01', 900], ['2026-07-01', 800], ['2026-07-31', 700])
    const reversedInput = [...sortedInput].reverse()
    const fromSorted = projectBacklog(sortedInput)!
    const fromReversed = projectBacklog(reversedInput)!
    expect(fromReversed).toEqual(fromSorted)
    // The caller's array must not be mutated in place.
    expect(reversedInput.map((p) => p.date)).toEqual(['2026-07-31', '2026-07-01', '2026-06-01'])
  })
})
