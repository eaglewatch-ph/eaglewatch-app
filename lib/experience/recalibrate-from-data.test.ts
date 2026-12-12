import { describe, it, expect } from 'vitest'
import { recalibrationPreview } from './recalibrate-from-data'
import type { EpisodeRow, GuardFact } from './types'

const DAYS_PER_YEAR = 365.25

function lastDayOfMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number)
  return new Date(Date.UTC(y, mo, 0, 12)).toISOString().slice(0, 10)
}

// Builds one lost episode (+ matching fact) per month so each guard's
// totalYearsLost === -net for that month (no gained episodes => net = -lost).
function lostFixture(monthsWithNet: { month: string; net: number }[]): {
  lostEpisodes: EpisodeRow[]
  factsById: Map<string, GuardFact>
} {
  const lostEpisodes: EpisodeRow[] = []
  const factsById = new Map<string, GuardFact>()
  monthsWithNet.forEach(({ month, net }, i) => {
    const id = `g${i}`
    lostEpisodes.push({
      employee_id: id, start_date: null, end_date: lastDayOfMonth(month),
      exit_reason: 'resigned', detachment_id: null,
    })
    factsById.set(id, {
      id, det: null, st: 'resigned', ew: -net * DAYS_PER_YEAR, out: 0, hs: null, os: null, lx: null,
    })
  })
  return { lostEpisodes, factsById }
}

describe('recalibrationPreview', () => {
  it('refuses on thin data — mirrors computeDrainThresholds\'s own refusal', () => {
    const r = recalibrationPreview({ today: '2026-07-24', gainedEpisodes: [], lostEpisodes: [], factsById: new Map() })
    expect(r).toEqual({ updated: false, reason: 'insufficient-organic-months', monthsAvailable: 2 })
  })

  it('wires per-month windowing + concatenation to match computeDrainThresholds on ≥6 organic months', () => {
    const monthsWithNet = ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10']
      .map((month, i) => ({ month, net: [-30, -82, -45, -60, -20, -75][i] }))
    const { lostEpisodes, factsById } = lostFixture(monthsWithNet)
    const r = recalibrationPreview({ today: '2026-11-01', gainedEpisodes: [], lostEpisodes, factsById })
    // worst = -82 (2026-06) → 1.5× = -123 → round10 = -120; danger = 2×warn.
    expect(r).toMatchObject({ updated: true, warn: -120, danger: -240 })
    if (r.updated) expect(r.basis.worstMonth).toEqual({ month: '2026-06', net: -82 })
  })
})
