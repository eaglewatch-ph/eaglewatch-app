import { describe, it, expect } from 'vitest'
import { toExitDays, detectExitSpikes, describeSpike, EXIT_SPIKE_AWAITING_NOTE, type ExitDay } from './exit-spike'
import { EXIT_METRICS, EXIT_SPIKE, EXITS_WATCH_LEVEL } from './thresholds'

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** `n` observed days of `perDay` exits each, ending the day before `endBefore`. */
function flatHistory(endBefore: string, n: number, perDay: number): ExitDay[] {
  return Array.from({ length: n }, (_, i) => {
    const day = addDays(endBefore, -(n - i))
    return { day, resigned: perDay, dismissed: 0, awolPermanent: 0, total: perDay }
  })
}

function day(d: string, total: number): ExitDay {
  return { day: d, resigned: total, dismissed: 0, awolPermanent: 0, total }
}

const TODAY = '2026-08-18'

describe('toExitDays', () => {
  it('folds the three exit metrics into one row per day', () => {
    const days = toExitDays([
      { day: '2026-08-10', metric_key: 'resigned', dim: 'total', value: 3 },
      { day: '2026-08-10', metric_key: 'dismissed', dim: 'total', value: 2 },
      { day: '2026-08-10', metric_key: 'awol_notice', dim: '4th', value: 1 },
    ])
    expect(days).toEqual([
      { day: '2026-08-10', resigned: 3, dismissed: 2, awolPermanent: 1, total: 6 },
    ])
  })

  it('ignores dims that are not an exit route', () => {
    const days = toExitDays([
      { day: '2026-08-10', metric_key: 'awol_notice', dim: '1st', value: 9 },
      { day: '2026-08-10', metric_key: 'resigned', dim: 'desirable', value: 4 },
      { day: '2026-08-10', metric_key: 'resigned', dim: 'total', value: 2 },
    ])
    expect(days[0].total).toBe(2)
  })

  it('does NOT count a day observed when its only rows are non-route dims', () => {
    // A phantom "observed zero" day would deflate every baseline it enters.
    const days = toExitDays([
      { day: '2026-08-10', metric_key: 'awol_notice', dim: '1st', value: 9 },
      { day: '2026-08-11', metric_key: 'resigned', dim: 'total', value: 2 },
    ])
    expect(days.map((d) => d.day)).toEqual(['2026-08-11'])
  })

  it('keeps a genuine zero day and never manufactures an absent one', () => {
    const days = toExitDays([
      { day: '2026-08-10', metric_key: 'resigned', dim: 'total', value: 0 },
      { day: '2026-08-12', metric_key: 'resigned', dim: 'total', value: 4 },
    ])
    expect(days.map((d) => d.day)).toEqual(['2026-08-10', '2026-08-12'])
    expect(days[0].total).toBe(0)
  })

  it('returns days in ascending order regardless of input order', () => {
    const days = toExitDays([
      { day: '2026-08-12', metric_key: 'resigned', dim: 'total', value: 1 },
      { day: '2026-08-10', metric_key: 'resigned', dim: 'total', value: 1 },
    ])
    expect(days.map((d) => d.day)).toEqual(['2026-08-10', '2026-08-12'])
  })
})

describe('detectExitSpikes', () => {
  it('flags a day 3x its baseline', () => {
    const days = [...flatHistory('2026-08-17', 20, 2), day('2026-08-17', 9)]
    const spikes = detectExitSpikes(days, { today: TODAY })
    expect(spikes.map((s) => s.day)).toEqual(['2026-08-17'])
    expect(spikes[0].baselineMean).toBe(2)
    expect(spikes[0].ratio).toBe(4.5)
    expect(spikes[0].baselineDays).toBe(20)
  })

  it('leaves an ordinary day alone', () => {
    const days = [...flatHistory('2026-08-17', 20, 2), day('2026-08-17', 4)]
    expect(detectExitSpikes(days, { today: TODAY })).toEqual([])
  })

  it('refuses to fire below the absolute floor, however big the ratio', () => {
    // baseline 0.05/day, so 2 exits is a 40x ratio — and still not news.
    const quiet = flatHistory('2026-08-17', 20, 0)
    quiet[0] = { ...quiet[0], resigned: 1, total: 1 }
    const days = [...quiet, day('2026-08-17', 2)]
    expect(detectExitSpikes(days, { today: TODAY })).toEqual([])
    expect(EXIT_SPIKE.minExits).toBe(EXITS_WATCH_LEVEL.value)
  })

  it('fires on the floor alone when the baseline is a flat zero', () => {
    const days = [...flatHistory('2026-08-17', 20, 0), day('2026-08-17', 3)]
    const spikes = detectExitSpikes(days, { today: TODAY })
    expect(spikes).toHaveLength(1)
    expect(spikes[0].ratio).toBeNull()
  })

  it('skips a day whose baseline is too thin to be a baseline', () => {
    const days = [...flatHistory('2026-08-17', 5, 1), day('2026-08-17', 20)]
    expect(detectExitSpikes(days, { today: TODAY })).toEqual([])
  })

  it('divides by OBSERVED days, not by calendar days — absent is not zero', () => {
    // 15 observed days at 4/day, but they are spread across 30 calendar days
    // with every other day missing. A calendar-day denominator would halve the
    // mean to 2 and make an ordinary 6 look like a 3x spike.
    const observed: ExitDay[] = []
    for (let i = 30; i >= 2; i -= 2) observed.push(day(addDays('2026-08-17', -i), 4))
    const days = [...observed, day('2026-08-17', 6)]
    expect(observed.length).toBeGreaterThanOrEqual(EXIT_SPIKE.minBaselineDays)
    const spikes = detectExitSpikes(days, { today: TODAY })
    expect(spikes).toEqual([])
  })

  it('never evaluates today — the nightly rollup has not written it yet', () => {
    const days = [...flatHistory(TODAY, 20, 1), day(TODAY, 50)]
    expect(detectExitSpikes(days, { today: TODAY })).toEqual([])
  })

  it('only evaluates days inside the lookback window, but baselines outside it', () => {
    const old = addDays(TODAY, -(EXIT_SPIKE.lookbackDays + 1))
    const days = [...flatHistory(old, 20, 1), day(old, 30)]
    expect(detectExitSpikes(days, { today: TODAY })).toEqual([])

    const recent = addDays(TODAY, -EXIT_SPIKE.lookbackDays)
    const days2 = [...flatHistory(recent, 20, 1), day(recent, 30)]
    expect(detectExitSpikes(days2, { today: TODAY }).map((s) => s.day)).toEqual([recent])
  })

  it('bounds the baseline to the trailing window', () => {
    // 20 loud days long ago, a quiet fortnight recently: the loud ones are past
    // the 30-day trailing edge and must not inflate the mean.
    const nearDays = EXIT_SPIKE.minBaselineDays
    const far = Array.from({ length: 20 }, (_, i) => day(addDays('2026-08-17', -(60 - i)), 40))
    const near = Array.from({ length: nearDays }, (_, i) => day(addDays('2026-08-17', -(nearDays - i)), 1))
    const spikes = detectExitSpikes([...far, ...near, day('2026-08-17', 8)], { today: TODAY })
    expect(spikes).toHaveLength(1)
    expect(spikes[0].baselineMean).toBe(1)
    expect(spikes[0].baselineDays).toBe(nearDays)
  })

  it('sorts worst ratio first, not newest first', () => {
    // Each spike enters the NEXT day's baseline, so 08-12 is measured against
    // a mean already lifted by 08-10 and 08-11 — a real property of a rolling
    // baseline, and the reason ordering by ratio is not ordering by size.
    const base = flatHistory('2026-08-10', 20, 2)
    const days = [...base, day('2026-08-10', 8), day('2026-08-11', 20), day('2026-08-12', 12)]
    const spikes = detectExitSpikes(days, { today: TODAY })
    expect(spikes.map((s) => s.day)).toEqual(['2026-08-11', '2026-08-10', '2026-08-12'])
    expect(spikes.map((s) => s.ratio)).toEqual([8.75, 4, 3.88])
  })

  it('re-tuned minBaselineDays: 14 observed days is the least a baseline needs, 13 is skipped', () => {
    // Pinned as a number on purpose: it was 10 until quiet days became real zeros (2026-10-30).
    expect(EXIT_SPIKE.minBaselineDays).toBe(14)
    const enough = [...flatHistory('2026-08-17', 14, 2), day('2026-08-17', 9)]
    expect(detectExitSpikes(enough, { today: TODAY }).map((s) => s.day)).toEqual(['2026-08-17'])
    const tooThin = [...flatHistory('2026-08-17', 13, 2), day('2026-08-17', 9)]
    expect(detectExitSpikes(tooThin, { today: TODAY })).toEqual([])
  })

  it('zero days (from the 2026-08-13 floor) enter the baseline — absent days (before it) do not', () => {
    // A fortnight where every other day is a real, written 0 (a zero row) and the rest see 4: mean 2.
    const withZeros: ExitDay[] = []
    for (let i = 14; i >= 1; i--) {
      const total = i % 2 === 0 ? 4 : 0
      withZeros.push({ day: addDays('2026-08-17', -i), resigned: total, dismissed: 0, awolPermanent: 0, total })
    }
    const asZero = detectExitSpikes([...withZeros, day('2026-08-17', 7)], { today: TODAY })
    expect(asZero).toHaveLength(1)
    expect(asZero[0].baselineMean).toBe(2)
    expect(asZero[0].baselineDays).toBe(14)
    expect(asZero[0].ratio).toBe(3.5)

    // Absent is not zero: the SAME fortnight with the quiet days missing (the pre-floor shape) leaves 7 observed
    // days of 4 — too thin to judge. And with enough of them the mean would be 4, so a 7 is no spike.
    const absent = withZeros.filter((d) => d.total > 0)
    expect(detectExitSpikes([...absent, day('2026-08-17', 7)], { today: TODAY })).toEqual([])
    expect(detectExitSpikes([...flatHistory('2026-08-17', 14, 4), day('2026-08-17', 7)], { today: TODAY })).toEqual([])
  })

  it('folds written zero rows into zero days and keeps absent days absent, end to end', () => {
    // Rows the way deployment_stat_daily returns them: quiet days from the floor carry zero rows for all three routes.
    const rows: Array<{ day: string; metric_key: string; dim: string; value: number }> = []
    for (let i = 14; i >= 1; i--) {
      const d = addDays('2026-08-17', -i)
      rows.push({ day: d, metric_key: 'resigned', dim: 'total', value: i === 14 ? 2 : 0 })
      rows.push({ day: d, metric_key: 'dismissed', dim: 'total', value: 0 })
      rows.push({ day: d, metric_key: 'awol_notice', dim: '4th', value: 0 })
    }
    rows.push({ day: '2026-08-17', metric_key: 'resigned', dim: 'total', value: 3 })
    const days = toExitDays(rows)
    expect(days).toHaveLength(15)
    expect(days.filter((d) => d.total === 0)).toHaveLength(13)
    const spikes = detectExitSpikes(days, { today: TODAY })
    // mean over 14 observed days = 2/14 = 0.14; 3 exits are >= 3x that and >= the 3-exit floor
    expect(spikes.map((s) => s.day)).toEqual(['2026-08-17'])
    expect(spikes[0].baselineDays).toBe(14)
  })

  it('evaluates days that are awaiting an import and marks them', () => {
    const days = [...flatHistory('2026-08-17', 20, 2), day('2026-08-17', 9)]
    const marked = detectExitSpikes(days, { today: TODAY, awaitingDays: ['2026-08-17'] })
    expect(marked.map((s) => s.day)).toEqual(['2026-08-17'])
    expect(marked[0].awaiting).toBe(true)
    // a flagged day that is not awaiting is not marked
    expect(detectExitSpikes(days, { today: TODAY, awaitingDays: ['2026-08-10'] })[0].awaiting).toBe(false)
    // and awaiting alone flags nothing
    const calm = [...flatHistory('2026-08-17', 20, 2), day('2026-08-17', 3)]
    expect(detectExitSpikes(calm, { today: TODAY, awaitingDays: ['2026-08-17'] })).toEqual([])
  })

  it('leaves awaiting days out of the baseline: uncovered zeros cannot make an ordinary day a spike', () => {
    // 20 covered days of 2/day, then six days no import has covered whose stored 0 means "not known yet", then 5.
    const zeros = ['2026-08-11', '2026-08-12', '2026-08-13', '2026-08-14', '2026-08-15', '2026-08-16']
    const days = [...flatHistory('2026-08-11', 20, 2), ...zeros.map((d) => day(d, 0)), day('2026-08-17', 5)]
    // control: if those zeros were REAL (covered), the mean is 40/26 = 1.54 and 5 >= 3x that, a spike
    expect(detectExitSpikes(days, { today: TODAY }).map((s) => s.day)).toEqual(['2026-08-17'])
    // awaiting: the baseline is the 20 covered days only (mean 2), and 5 < 3 x 2
    expect(detectExitSpikes(days, { today: TODAY, awaitingDays: [...zeros, '2026-08-17'] })).toEqual([])
  })

  it('reports the covered baseline when a real spike is still flagged', () => {
    const zeros = ['2026-08-15', '2026-08-16']
    const days = [...flatHistory('2026-08-15', 20, 2), ...zeros.map((d) => day(d, 0)), day('2026-08-17', 9)]
    const [spike] = detectExitSpikes(days, { today: TODAY, awaitingDays: [...zeros, '2026-08-17'] })
    expect(spike).toMatchObject({ day: '2026-08-17', baselineMean: 2, baselineDays: 20, ratio: 4.5, awaiting: true })
  })

  it('too few covered days behind a day means it is not evaluated at all', () => {
    const awaitingDays = Array.from({ length: 10 }, (_, i) => addDays('2026-08-07', i)) // 08-07 .. 08-16
    const days = [...flatHistory('2026-08-07', 8, 2), ...awaitingDays.map((d) => day(d, 2)), day('2026-08-17', 9)]
    expect(detectExitSpikes(days, { today: TODAY })).toHaveLength(1) // 18 observed days: evaluated
    expect(detectExitSpikes(days, { today: TODAY, awaitingDays })).toEqual([]) // only 8 covered: skipped
  })

  it('marks nothing when the import state is unknown (old schema) or empty', () => {
    const days = [...flatHistory('2026-08-17', 20, 2), day('2026-08-17', 9)]
    expect(detectExitSpikes(days, { today: TODAY })[0].awaiting).toBe(false)
    expect(detectExitSpikes(days, { today: TODAY, awaitingDays: new Set() })[0].awaiting).toBe(false)
  })

  it('honours explicit option overrides', () => {
    const days = [...flatHistory('2026-08-17', 20, 2), day('2026-08-17', 5)]
    expect(detectExitSpikes(days, { today: TODAY })).toEqual([])
    expect(detectExitSpikes(days, { today: TODAY, multiplier: 2 }).map((s) => s.day)).toEqual(['2026-08-17'])
  })

  it('handles an empty history without throwing', () => {
    expect(detectExitSpikes([], { today: TODAY })).toEqual([])
  })
})

describe('describeSpike', () => {
  it('names the count, the ratio, the baseline and the breakdown', () => {
    const [spike] = detectExitSpikes(
      [...flatHistory('2026-08-17', 20, 2), { day: '2026-08-17', resigned: 5, dismissed: 3, awolPermanent: 1, total: 9 }],
      { today: TODAY },
    )
    const text = describeSpike(spike)
    expect(text).toContain('9 exits')
    expect(text).toContain('4.5x the 30-day average')
    expect(text).toContain('5 resigned, 3 dismissed, 1 AWOL permanent')
  })

  it('omits routes that contributed nothing, and says so when the baseline is flat zero', () => {
    const [spike] = detectExitSpikes(
      [...flatHistory('2026-08-17', 20, 0), { day: '2026-08-17', resigned: 3, dismissed: 0, awolPermanent: 0, total: 3 }],
      { today: TODAY },
    )
    const text = describeSpike(spike)
    expect(text).toContain('against a flat baseline of 0')
    expect(text).toContain('3 resigned')
    expect(text).not.toContain('dismissed')
  })
})

describe('describeSpike — awaiting an import', () => {
  it('says "may still rise" only for a day no import has covered yet', () => {
    const days = [...flatHistory('2026-08-17', 20, 2), day('2026-08-17', 9)]
    const [awaiting] = detectExitSpikes(days, { today: TODAY, awaitingDays: ['2026-08-17'] })
    const [covered] = detectExitSpikes(days, { today: TODAY })
    expect(describeSpike(awaiting)).toContain(EXIT_SPIKE_AWAITING_NOTE)
    expect(describeSpike(awaiting)).toContain('may still rise')
    expect(describeSpike(covered)).not.toContain('may still rise')
    expect(describeSpike(awaiting).startsWith(describeSpike(covered))).toBe(true)
  })
})

describe('EXIT_METRICS lockstep', () => {
  it('is the exact triple the detector folds — a fourth route would be counted nowhere', () => {
    expect(EXIT_METRICS.map((m) => `${m.metricKey}.${m.dim}`)).toEqual([
      'resigned.total',
      'dismissed.total',
      'awol_notice.4th',
    ])
  })

  it('is what toExitDays actually sums', () => {
    const rows = EXIT_METRICS.map((m) => ({ day: '2026-08-10', metric_key: m.metricKey, dim: m.dim, value: 1 }))
    expect(toExitDays(rows)[0].total).toBe(EXIT_METRICS.length)
  })
})
