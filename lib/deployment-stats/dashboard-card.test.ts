import { describe, it, expect } from 'vitest'
import { buildDeploymentStatsCardModel, deploymentCardWindow, DEPLOYMENT_CARD_ESTIMATE_NOTE } from './dashboard-card'
import type { ImportStateRow, StatRow } from './types'

// Synthetic data only. Card window: the 14 finished days ending YESTERDAY (D9) — today is still open.
const TODAY = '2026-10-20'
const RANGE = { from: '2026-10-06', yesterday: '2026-10-19' }

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

function row(day: string, metric_key: string, dim: string, value: number, estimated = 0): StatRow {
  return { day, metric_key, dim, value, estimated, source: 'app' }
}

/** Yesterday's three exit routes. */
function exitsYesterday(resigned: number, dismissed: number, awol: number): StatRow[] {
  return [
    row(RANGE.yesterday, 'resigned', 'total', resigned),
    row(RANGE.yesterday, 'dismissed', 'total', dismissed),
    row(RANGE.yesterday, 'awol_notice', '4th', awol),
  ]
}

describe('deploymentCardWindow', () => {
  it('is exactly the 14 days ending yesterday', () => {
    expect(deploymentCardWindow(TODAY)).toEqual({ from: '2026-10-06', to: '2026-10-19', yesterday: '2026-10-19' })
    expect(addDays('2026-10-06', 13)).toBe('2026-10-19') // 14 days inclusive
  })

  it('rolls over month and year ends the PHT way', () => {
    expect(deploymentCardWindow('2026-11-01')).toEqual({ from: '2026-10-18', to: '2026-10-31', yesterday: '2026-10-31' })
    expect(deploymentCardWindow('2027-01-01')).toEqual({ from: '2026-12-18', to: '2026-12-31', yesterday: '2026-12-31' })
  })

  it('agrees with the range the model is built from', () => {
    const w = deploymentCardWindow(TODAY)
    expect({ from: w.from, yesterday: w.yesterday }).toEqual(RANGE)
  })
})

describe('buildDeploymentStatsCardModel', () => {
  it('exact numbers print exactly as before — plain, no ≈, no forced decimals', () => {
    const rows = [
      ...exitsYesterday(2, 1, 0),
      row('2026-10-10', 'movement_in', 'total', 12),
      row('2026-10-12', 'movement_out', 'total', 9),
    ]
    const m = buildDeploymentStatsCardModel(rows, RANGE)
    expect(m.heroText).toBe('3')
    expect(m.severity).toBe('warn')
    expect(m.inText).toBe('12')
    expect(m.outText).toBe('9')
    expect(m.hasEstimate).toBe(false)
    expect(m.exitsSpark).toHaveLength(14)
    expect(m.exitsSpark[m.exitsSpark.length - 1]).toBe(3) // yesterday is the last point
  })

  it('today is not part of the card: a row dated today is left out of the sums and the sparkline', () => {
    const rows = [
      ...exitsYesterday(1, 0, 0),
      row(TODAY, 'resigned', 'total', 5), // a half-finished day must not lift the sparkline ...
      row(TODAY, 'movement_in', 'total', 100), // ... nor the sums
      row(TODAY, 'movement_out', 'total', 100),
      row('2026-10-19', 'movement_in', 'total', 4),
      row('2026-10-19', 'movement_out', 'total', 2),
    ]
    const m = buildDeploymentStatsCardModel(rows, RANGE)
    expect(m.inText).toBe('4')
    expect(m.outText).toBe('2')
    expect(m.exitsSpark).toHaveLength(14)
    expect(m.exitsSpark[13]).toBe(1) // yesterday, not today's 5
    expect(m.exitsSpark).not.toContain(5)
    expect(m.heroText).toBe('1')
  })

  it('a row dated today alone leaves the card empty, not a fake reading', () => {
    const m = buildDeploymentStatsCardModel([row(TODAY, 'movement_in', 'total', 9), row(TODAY, 'resigned', 'total', 9)], RANGE)
    expect(m.inText).toBe('—')
    expect(m.heroText).toBe('—')
    expect(m.exitsSpark.every((v) => v === null)).toBe(true)
  })

  it('the first day of the window is in, the day before it is out', () => {
    const rows = [row('2026-10-06', 'movement_in', 'total', 3), row('2026-10-05', 'movement_in', 'total', 50)]
    const m = buildDeploymentStatsCardModel(rows, RANGE)
    expect(m.inText).toBe('3')
  })

  it('movements in/out that include weekly-import estimates read ≈ with one decimal (.0 dropped)', () => {
    const rows = [
      ...exitsYesterday(0, 0, 0),
      // in: 13 spread days of 0.5 + one day 1.8 (0.8 of it spread) = 8.3, all but 1 estimated
      ...Array.from({ length: 13 }, (_, i) => row(addDays('2026-10-06', i), 'movement_in', 'total', 0.5, 0.5)),
      row('2026-10-19', 'movement_in', 'total', 1.8, 0.8),
      // out: 14 spread days of 0.5 = exactly 7
      ...Array.from({ length: 14 }, (_, i) => row(addDays('2026-10-06', i), 'movement_out', 'total', 0.5, 0.5)),
    ]
    const m = buildDeploymentStatsCardModel(rows, RANGE)
    expect(m.inText).toBe('≈8.3')
    expect(m.outText).toBe('≈7')
    expect(m.hasEstimate).toBe(true)
    expect(m.heroText).toBe('0') // exits are exact: a real zero, no ≈
    expect(DEPLOYMENT_CARD_ESTIMATE_NOTE).toContain('≈ estimated')
  })

  it('only the figure that carries an estimate gets the ≈', () => {
    const rows = [
      ...exitsYesterday(1, 0, 0),
      row('2026-10-10', 'movement_in', 'total', 2.5, 2.5),
      row('2026-10-12', 'movement_out', 'total', 4),
    ]
    const m = buildDeploymentStatsCardModel(rows, RANGE)
    expect(m.inText).toBe('≈2.5')
    expect(m.outText).toBe('4')
  })

  it('a tiny estimate still marks a round figure ≈ (a flag, not a size)', () => {
    const rows = [row('2026-10-10', 'movement_in', 'total', 3, 0.0001)]
    expect(buildDeploymentStatsCardModel(rows, RANGE).inText).toBe('≈3')
  })

  it('an estimated exit (should one ever be spread) marks the hero and the card but keeps the sparkline numeric', () => {
    const rows = [
      row(RANGE.yesterday, 'resigned', 'total', 3.4, 1.4),
      row(RANGE.yesterday, 'dismissed', 'total', 0),
      row(RANGE.yesterday, 'awol_notice', '4th', 0),
    ]
    const m = buildDeploymentStatsCardModel(rows, RANGE)
    expect(m.heroText).toBe('≈3.4')
    expect(m.severity).toBe('warn') // the exact numeric value still drives the level
    expect(m.hasEstimate).toBe(true)
    expect(m.exitsSpark[m.exitsSpark.length - 1]).toBe(3.4)
  })

  it('a range with no rows is "—" and a gap, never a fake zero; no estimate note', () => {
    const m = buildDeploymentStatsCardModel([], RANGE)
    expect(m.heroText).toBe('—')
    expect(m.severity).toBe('ok')
    expect(m.inText).toBe('—')
    expect(m.outText).toBe('—')
    expect(m.hasEstimate).toBe(false)
    expect(m.exitsSpark.every((v) => v === null)).toBe(true)
  })

  it('a written zero is a zero ("0"), not a gap — the quiet-day rows from the floor', () => {
    const m = buildDeploymentStatsCardModel(exitsYesterday(0, 0, 0), RANGE)
    expect(m.heroText).toBe('0')
    expect(m.exitsSpark[m.exitsSpark.length - 1]).toBe(0)
  })

  it('absent ≠ zero for the hero: one route with a row is enough, the silent ones count as 0', () => {
    const m = buildDeploymentStatsCardModel([row(RANGE.yesterday, 'dismissed', 'total', 4)], RANGE)
    expect(m.heroText).toBe('4')
    expect(m.severity).toBe('warn')
  })

  it.each([
    [2, 'ok'],
    [3, 'warn'],
    [5, 'warn'],
    [6, 'danger'],
    [11, 'danger'],
  ] as const)('severity for %i exits yesterday is %s (3 amber, 6 red)', (n, level) => {
    expect(buildDeploymentStatsCardModel(exitsYesterday(n, 0, 0), RANGE).severity).toBe(level)
  })
})

describe('buildDeploymentStatsCardModel — days awaiting an import', () => {
  const state = (day: string, awaiting: boolean): ImportStateRow =>
    ({ day, awaiting, run_day: awaiting ? null : '2026-10-17', window_start: null, batch_events: null, batch_returns: null })
  /** Every day of the card window covered except the given ones. */
  const stateWith = (...awaitingDays: string[]): ImportStateRow[] =>
    Array.from({ length: 14 }, (_, i) => addDays(RANGE.from, i)).map((d) => state(d, awaitingDays.includes(d)))
  const Y = RANGE.yesterday
  const Y2 = '2026-10-18'

  it('yesterday awaiting with a stored 0 reads "—" captioned "awaiting import", severity ok, never "0"', () => {
    const m = buildDeploymentStatsCardModel(exitsYesterday(0, 0, 0), RANGE, stateWith(Y))
    expect(m.heroText).toBe('—')
    expect(m.heroCaption).toBe('awaiting import')
    expect(m.severity).toBe('ok')
  })

  it('yesterday awaiting with nothing stored is the same: "—" captioned "awaiting import", severity ok', () => {
    expect(buildDeploymentStatsCardModel([], RANGE, stateWith(Y)))
      .toMatchObject({ heroText: '—', heroCaption: 'awaiting import', severity: 'ok' })
  })

  it('yesterday awaiting with n exits stored keeps the number short, captions it "so far", severity from n', () => {
    expect(buildDeploymentStatsCardModel(exitsYesterday(2, 0, 0), RANGE, stateWith(Y)))
      .toMatchObject({ heroText: '2', heroCaption: 'so far', severity: 'ok' })
    expect(buildDeploymentStatsCardModel(exitsYesterday(3, 0, 0), RANGE, stateWith(Y)))
      .toMatchObject({ heroText: '3', heroCaption: 'so far', severity: 'warn' })
    expect(buildDeploymentStatsCardModel(exitsYesterday(5, 1, 0), RANGE, stateWith(Y)))
      .toMatchObject({ heroText: '6', heroCaption: 'so far', severity: 'danger' })
  })

  it('the awaiting hero text never carries words (the big slot stays short)', () => {
    for (const rows of [[], exitsYesterday(0, 0, 0), exitsYesterday(4, 0, 0)]) {
      expect(buildDeploymentStatsCardModel(rows, RANGE, stateWith(Y)).heroText).toMatch(/^(—|\d+)$/)
    }
  })

  it('a covered yesterday is unchanged even when earlier days await', () => {
    const m = buildDeploymentStatsCardModel(exitsYesterday(0, 0, 0), RANGE, stateWith('2026-10-10'))
    expect(m.heroText).toBe('0')
    expect(m.heroCaption).toBeNull()
    expect(m.severity).toBe('ok')
  })

  it('the subtitle gains "covered through D Mon" when any of the 14 days awaits', () => {
    const m = buildDeploymentStatsCardModel(exitsYesterday(0, 0, 0), RANGE, stateWith(Y2, Y))
    expect(m.subtitle).toBe('Exits yesterday — ≥3 amber, ≥6 red · covered through 17 Oct')
    expect(buildDeploymentStatsCardModel([], RANGE, stateWith()).subtitle).toBe('Exits yesterday — ≥3 amber, ≥6 red')
  })

  it('an earlier awaiting day never lets the subtitle claim coverage past it', () => {
    const m = buildDeploymentStatsCardModel([], RANGE, stateWith('2026-10-10'))
    expect(m.subtitle).toBe('Exits yesterday — ≥3 amber, ≥6 red · covered through 9 Oct, 1 day awaiting import')
  })

  it('the first day awaiting with the other 13 covered names the awaiting day, never "no day covered yet"', () => {
    const m = buildDeploymentStatsCardModel([], RANGE, stateWith(RANGE.from))
    expect(m.subtitle).toBe('Exits yesterday — ≥3 amber, ≥6 red · 1 day awaiting import')
    expect(m.subtitle).not.toContain('no day covered yet')
    expect(m.subtitle).not.toContain('covered through')
    expect(m.windowText).toBe('13 of 14 days · through 19 Oct')
    const two = buildDeploymentStatsCardModel([], RANGE, stateWith(RANGE.from, addDays(RANGE.from, 1)))
    expect(two.subtitle).toBe('Exits yesterday — ≥3 amber, ≥6 red · 2 days awaiting import')
  })

  it('"no day covered yet" only when all 14 days await', () => {
    const all = Array.from({ length: 14 }, (_, i) => state(addDays(RANGE.from, i), true))
    expect(buildDeploymentStatsCardModel([], RANGE, all).subtitle).toBe('Exits yesterday — ≥3 amber, ≥6 red · no day covered yet')
  })

  it('the in/out window text says how many days were summed, with an internal gap too', () => {
    const gap = buildDeploymentStatsCardModel([], RANGE, stateWith('2026-10-10'))
    expect(gap.windowText).toBe('13 of 14 days · through 19 Oct')
  })

  it('14-day in/out are covered-only and say "through D Mon"', () => {
    const rows = [
      row('2026-10-10', 'movement_in', 'total', 4), row('2026-10-12', 'movement_out', 'total', 2),
      row(Y2, 'movement_in', 'total', 9), row(Y, 'movement_out', 'total', 9), // awaiting days: out of the sums
    ]
    const m = buildDeploymentStatsCardModel(rows, RANGE, stateWith(Y2, Y))
    expect(m.inText).toBe('4')
    expect(m.outText).toBe('2')
    expect(m.windowText).toBe('12 of 14 days · through 17 Oct')
  })

  it('with every day awaiting, in/out read "—" (never 0)', () => {
    const all = Array.from({ length: 14 }, (_, i) => state(addDays(RANGE.from, i), true))
    const m = buildDeploymentStatsCardModel([row(Y, 'movement_in', 'total', 3)], RANGE, all)
    expect(m.inText).toBe('—')
    expect(m.outText).toBe('—')
    expect(m.windowText).toBe('0 of 14 days covered')
    expect(m.subtitle).toContain('no day covered yet')
  })

  it('awaiting days are gaps in the exits sparkline; covered days keep their value', () => {
    const rows = [
      row('2026-10-15', 'resigned', 'total', 2), row('2026-10-16', 'resigned', 'total', 0),
      row(Y2, 'resigned', 'total', 4), row(Y, 'resigned', 'total', 1),
    ]
    const m = buildDeploymentStatsCardModel(rows, RANGE, stateWith(Y2, Y))
    // 15, 16 Oct covered; 17 Oct has no row; 18 and 19 Oct await (their stored 4 and 1 are not drawn)
    expect(m.exitsSpark.slice(-5)).toEqual([2, 0, null, null, null])
  })

  it('exits get "+k so far in N awaiting days" (the awaiting days\' stored values, a lower bound)', () => {
    const rows = [...exitsYesterday(2, 0, 0), row(Y2, 'resigned', 'total', 1)]
    expect(buildDeploymentStatsCardModel(rows, RANGE, stateWith(Y2, Y)).exitsAwaitingNote).toBe('+3 so far in 2 awaiting days')
    expect(buildDeploymentStatsCardModel(exitsYesterday(0, 0, 0), RANGE, stateWith(Y)).exitsAwaitingNote).toBeNull()
    expect(buildDeploymentStatsCardModel(rows, RANGE).exitsAwaitingNote).toBeNull()
  })

  it('an awaiting day\'s estimate does not mark the card ≈', () => {
    const rows = [row(Y, 'movement_in', 'total', 2, 2), row('2026-10-10', 'movement_in', 'total', 1)]
    expect(buildDeploymentStatsCardModel(rows, RANGE, stateWith(Y)).hasEstimate).toBe(false)
  })

  it('old schema: no import state gives exactly today\'s output', () => {
    const rows = [
      ...exitsYesterday(2, 1, 0), row('2026-10-10', 'movement_in', 'total', 12), row('2026-10-12', 'movement_out', 'total', 9),
    ]
    const withNone = buildDeploymentStatsCardModel(rows, RANGE, [])
    expect(withNone).toEqual(buildDeploymentStatsCardModel(rows, RANGE))
    expect(withNone).toMatchObject({
      heroText: '3', heroCaption: null, severity: 'warn', inText: '12', outText: '9', windowText: '14 days to yesterday',
      subtitle: 'Exits yesterday — ≥3 amber, ≥6 red', exitsAwaitingNote: null,
    })
    // an import state with every day covered is the same card too
    expect(buildDeploymentStatsCardModel(rows, RANGE, stateWith())).toEqual(withNone)
  })
})
