// lib/training/settings.test.ts
import { describe, it, expect } from 'vitest'
import { parseTrainingSettings, TRAINING_SETTINGS_DEFAULTS, TRAINING_GATE_MODE_DEFAULT } from './settings'

describe('parseTrainingSettings', () => {
  it('returns defaults when no rows', () => {
    expect(parseTrainingSettings([])).toEqual(TRAINING_SETTINGS_DEFAULTS)
  })
  it('parses + clamps to sane bounds', () => {
    expect(parseTrainingSettings([
      { key: 'training.stuck_threshold_days', value: '3' },
      { key: 'training.soft_deadline_days', value: '21' },
    ])).toEqual({ stuckThresholdDays: 3, softDeadlineDays: 21, gateMode: 'soft', recertSweepMaxPerRun: 500, stuckSweepMaxPerRun: 200, refresherDueSoonDays: 14, retroEnforcementMode: 'soft', retroGraceDays: 14, retroScheduledHardAt: null })
  })
  it('ignores junk + clamps negatives/huge', () => {
    expect(parseTrainingSettings([
      { key: 'training.stuck_threshold_days', value: '-5' },
      { key: 'training.soft_deadline_days', value: '999' },
    ])).toEqual({ stuckThresholdDays: 1, softDeadlineDays: 365, gateMode: 'soft', recertSweepMaxPerRun: 500, stuckSweepMaxPerRun: 200, refresherDueSoonDays: 14, retroEnforcementMode: 'soft', retroGraceDays: 14, retroScheduledHardAt: null })
  })
})

describe('parseTrainingSettings — refresherDueSoonDays', () => {
  it('defaults to 14 when unset', () => {
    expect(parseTrainingSettings([]).refresherDueSoonDays).toBe(14)
  })
  it('parses a set value', () => {
    expect(parseTrainingSettings([{ key: 'training.refresher_due_soon_days', value: '30' }]).refresherDueSoonDays).toBe(30)
  })
  it('clamps to 1–365 and ignores junk', () => {
    expect(parseTrainingSettings([{ key: 'training.refresher_due_soon_days', value: '0' }]).refresherDueSoonDays).toBe(1)
    expect(parseTrainingSettings([{ key: 'training.refresher_due_soon_days', value: '999' }]).refresherDueSoonDays).toBe(365)
    expect(parseTrainingSettings([{ key: 'training.refresher_due_soon_days', value: 'abc' }]).refresherDueSoonDays).toBe(14)
  })
})

describe('parseTrainingSettings — recertSweepMaxPerRun', () => {
  it('parses recertSweepMaxPerRun and clamps it', () => {
    expect(parseTrainingSettings([{ key: 'training.refresher_sweep_max_per_run', value: '750' }]).recertSweepMaxPerRun).toBe(750)
    // clamp floor 1, ceiling 100000
    expect(parseTrainingSettings([{ key: 'training.refresher_sweep_max_per_run', value: '0' }]).recertSweepMaxPerRun).toBe(1)
    expect(parseTrainingSettings([{ key: 'training.refresher_sweep_max_per_run', value: '999999' }]).recertSweepMaxPerRun).toBe(100000)
  })

  it('defaults recertSweepMaxPerRun to 500 when unset', () => {
    expect(parseTrainingSettings([]).recertSweepMaxPerRun).toBe(500)
  })
})

describe('parseTrainingSettings — gateMode', () => {
  it('parses a valid gate mode', () => {
    expect(parseTrainingSettings([{ key: 'training.gate_mode', value: 'hard' }]).gateMode).toBe('hard')
  })
  it('falls back to the default for an invalid value', () => {
    expect(parseTrainingSettings([{ key: 'training.gate_mode', value: 'nope' }]).gateMode)
      .toBe(TRAINING_GATE_MODE_DEFAULT)
  })
  it('defaults to soft when the key is missing', () => {
    expect(parseTrainingSettings([]).gateMode).toBe('soft')
    expect(TRAINING_GATE_MODE_DEFAULT).toBe('soft')
  })
})

describe('parseTrainingSettings — retro fields', () => {
  it('defaults retro mode soft / grace 14 when absent', () => {
    const s = parseTrainingSettings([])
    expect(s.retroEnforcementMode).toBe('soft')
    expect(s.retroGraceDays).toBe(14)
  })
  it('reads + clamps retro grace, validates mode', () => {
    const s = parseTrainingSettings([
      { key: 'training.retro_enforcement_mode', value: 'hard' },
      { key: 'training.retro_grace_days', value: '0' },
    ])
    expect(s.retroEnforcementMode).toBe('hard')
    expect(s.retroGraceDays).toBe(0)
  })
  it('falls back to soft on a garbage retro mode', () => {
    expect(parseTrainingSettings([{ key: 'training.retro_enforcement_mode', value: 'bogus' }]).retroEnforcementMode).toBe('soft')
  })
  it('reads retroScheduledHardAt when present, null when absent', () => {
    expect(parseTrainingSettings([]).retroScheduledHardAt).toBeNull()
    const s = parseTrainingSettings([{ key: 'training.retro_enforcement_scheduled_hard_at', value: '2026-07-01T00:00:00.000Z' }])
    expect(s.retroScheduledHardAt).toBe('2026-07-01T00:00:00.000Z')
  })
})
