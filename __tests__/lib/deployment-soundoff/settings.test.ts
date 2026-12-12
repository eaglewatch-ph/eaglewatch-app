import { describe, it, expect } from 'vitest'
import {
  ARRIVAL_SETTINGS_KEYS,
  resolveArrivalDefaults,
  resolveEffectiveWindows,
  resolveEffectiveEscalation,
} from '@/lib/deployment-soundoff/settings'

describe('resolveArrivalDefaults', () => {
  it('uses built-in defaults when rows are empty', () => {
    expect(resolveArrivalDefaults([])).toEqual({
      graceMinutes: 120, reminderMinutes: 30, escalationHours: 2,
      tier1Minutes: 120, tier2Minutes: 1440,
    })
  })
  it('reads valid overrides', () => {
    const rows = [
      { key: ARRIVAL_SETTINGS_KEYS.defaultGraceMinutes, value: '90' },
      { key: ARRIVAL_SETTINGS_KEYS.defaultReminderMinutes, value: '15' },
      { key: ARRIVAL_SETTINGS_KEYS.escalationHours, value: '3' },
      { key: ARRIVAL_SETTINGS_KEYS.defaultEscalationTier1Minutes, value: '45' },
      { key: ARRIVAL_SETTINGS_KEYS.defaultEscalationTier2Minutes, value: '90' },
    ]
    expect(resolveArrivalDefaults(rows)).toEqual({
      graceMinutes: 90, reminderMinutes: 15, escalationHours: 3,
      tier1Minutes: 45, tier2Minutes: 90,
    })
  })
  it('falls back to default for out-of-range / non-numeric / empty', () => {
    const rows = [
      { key: ARRIVAL_SETTINGS_KEYS.defaultGraceMinutes, value: '99999' }, // > 1440
      { key: ARRIVAL_SETTINGS_KEYS.defaultReminderMinutes, value: 'abc' },
      { key: ARRIVAL_SETTINGS_KEYS.escalationHours, value: '0' },           // < 1
      { key: ARRIVAL_SETTINGS_KEYS.defaultEscalationTier1Minutes, value: '0' },      // < 1
      { key: ARRIVAL_SETTINGS_KEYS.defaultEscalationTier2Minutes, value: '99999' },  // > 10080
    ]
    expect(resolveArrivalDefaults(rows)).toEqual({
      graceMinutes: 120, reminderMinutes: 30, escalationHours: 2,
      tier1Minutes: 120, tier2Minutes: 1440,
    })
  })
})

describe('resolveEffectiveWindows', () => {
  const globals = { graceMinutes: 90, reminderMinutes: 20, escalationHours: 2, tier1Minutes: 60, tier2Minutes: 120 }
  it('uses the detachment override when present + valid', () => {
    expect(resolveEffectiveWindows({ arrival_grace_minutes: 60, arrival_reminder_minutes: 10 }, globals))
      .toEqual({ graceMinutes: 60, reminderMinutes: 10 })
  })
  it('falls back to the global when the detachment value is null', () => {
    expect(resolveEffectiveWindows({ arrival_grace_minutes: null, arrival_reminder_minutes: null }, globals))
      .toEqual({ graceMinutes: 90, reminderMinutes: 20 })
  })
  it('falls back to the global when the detachment value is out of range', () => {
    expect(resolveEffectiveWindows({ arrival_grace_minutes: -5, arrival_reminder_minutes: 9999 }, globals))
      .toEqual({ graceMinutes: 90, reminderMinutes: 20 })
  })
  it('supports a partial override (grace set, reminder inherited)', () => {
    expect(resolveEffectiveWindows({ arrival_grace_minutes: 45, arrival_reminder_minutes: null }, globals))
      .toEqual({ graceMinutes: 45, reminderMinutes: 20 })
  })
})

describe('resolveEffectiveEscalation', () => {
  const globals = { graceMinutes: 90, reminderMinutes: 20, escalationHours: 2, tier1Minutes: 60, tier2Minutes: 120 }
  it('uses detachment overrides when present + valid', () => {
    expect(resolveEffectiveEscalation(
      { arrival_escalation_tier1_minutes: 30, arrival_escalation_tier2_minutes: 90 },
      globals,
    )).toEqual({ tier1Minutes: 30, tier2Minutes: 90 })
  })
  it('falls back to global when detachment values are null', () => {
    expect(resolveEffectiveEscalation(
      { arrival_escalation_tier1_minutes: null, arrival_escalation_tier2_minutes: null },
      globals,
    )).toEqual({ tier1Minutes: 60, tier2Minutes: 120 })
  })
  it('falls back to global when detachment values are out of range', () => {
    expect(resolveEffectiveEscalation(
      { arrival_escalation_tier1_minutes: 0, arrival_escalation_tier2_minutes: 99999 }, // 0 < 1; 99999 > 10080
      globals,
    )).toEqual({ tier1Minutes: 60, tier2Minutes: 120 })
  })
  it('supports partial override (tier1 set, tier2 inherited)', () => {
    expect(resolveEffectiveEscalation(
      { arrival_escalation_tier1_minutes: 45, arrival_escalation_tier2_minutes: null },
      globals,
    )).toEqual({ tier1Minutes: 45, tier2Minutes: 120 })
  })
})

import { ARRIVAL_CHRONIC_KEYS, resolveChronicThreshold } from '@/lib/deployment-soundoff/settings'

describe('resolveChronicThreshold', () => {
  it('uses built-in defaults when rows are empty', () => {
    expect(resolveChronicThreshold([])).toEqual({ missedThreshold: 3, windowDays: 30 })
  })
  it('reads valid overrides', () => {
    const rows = [
      { key: ARRIVAL_CHRONIC_KEYS.missedThreshold, value: '5' },
      { key: ARRIVAL_CHRONIC_KEYS.windowDays, value: '60' },
    ]
    expect(resolveChronicThreshold(rows)).toEqual({ missedThreshold: 5, windowDays: 60 })
  })
  it('falls back for out-of-range / non-numeric', () => {
    const rows = [
      { key: ARRIVAL_CHRONIC_KEYS.missedThreshold, value: '0' },    // < 1
      { key: ARRIVAL_CHRONIC_KEYS.windowDays, value: '999' },        // > 120
    ]
    expect(resolveChronicThreshold(rows)).toEqual({ missedThreshold: 3, windowDays: 30 })
  })
})
