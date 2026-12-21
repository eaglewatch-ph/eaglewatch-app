import { describe, expect, it, vi } from 'vitest'

// The failure caught: a failed `app_settings` read was ignored, so the calibration page showed "Built-in default" thresholds with no
// override and pre-filled the form with -120 / -240, on the one page whose job is to show where the thresholds come from.
vi.mock('server-only', () => ({}))
vi.mock('@/lib/experience/load', () => ({ loadExperienceData: vi.fn(async () => ({ today: '2026-12-01' })) }))
vi.mock('@/lib/experience/recalibrate-from-data', () => ({
  recalibrationPreview: () => ({ updated: false, reason: 'insufficient-organic-months', monthsAvailable: 0 }),
}))
vi.mock('@/lib/experience/flow', () => ({
  gainedRows: () => [], lostRows: () => [], flowKpis: () => ({ netYears: 0 }),
}))

import { loadDrainCalibrationData } from '../data'
import { ExperienceReadError } from '@/lib/experience/read-error'

const admin = (settings: { data: unknown; error: unknown }) => ({
  from: () => ({ select: () => ({ in: async () => settings }) }),
})

describe('loadDrainCalibrationData', () => {
  it('loads when the settings read works', async () => {
    const out = await loadDrainCalibrationData(admin({ data: [], error: null }) as never)
    expect(out.resolved.source).toBe('default')
  })

  it('rejects with ExperienceReadError when the settings read fails, instead of showing the built-in default', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(loadDrainCalibrationData(admin({ data: null, error: { code: '57014', message: 'timeout' } }) as never))
      .rejects.toBeInstanceOf(ExperienceReadError)
    quiet.mockRestore()
  })
})
