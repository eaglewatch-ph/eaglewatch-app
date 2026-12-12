import { describe, expect, it } from 'vitest'
import {
  DAYS_WITHOUT_AMBER,
  DAYS_WITHOUT_RED,
  daysWithoutLabel,
  daysWithoutTone,
  meetsDaysWithoutFilter,
  type DaysWithoutFields,
} from '@/lib/dar/days-without'

const counted = (days_without: number | null, never_filed = false): DaysWithoutFields => ({
  days_without,
  days_without_state: 'counted',
  never_filed,
})
const other = (days_without_state: DaysWithoutFields['days_without_state']): DaysWithoutFields => ({
  days_without: null,
  days_without_state,
  never_filed: false,
})

describe('days-without thresholds', () => {
  it('amber at 2, red at 3', () => {
    expect(DAYS_WITHOUT_AMBER).toBe(2)
    expect(DAYS_WITHOUT_RED).toBe(3)
  })
})

describe('daysWithoutLabel', () => {
  it.each([
    [other('not_counted'), '—'],
    [other('unavailable'), '?'],
    [other('cannot_file'), "can't file"],
    [counted(0), '0'],
    [counted(1), '1 day'],
    [counted(5), '5 days'],
    [counted(3, true), 'never filed · 3 days'],
    [counted(1, true), 'never filed · 1 day'],
    [counted(null, true), 'never filed'],
  ])('%j -> %s', (row, label) => {
    expect(daysWithoutLabel(row)).toBe(label)
  })
})

describe('daysWithoutTone', () => {
  it.each([
    [counted(0), 'plain'],
    [counted(1), 'plain'],
    [counted(2), 'amber'],
    [counted(3), 'red'],
    [counted(9), 'red'],
    [counted(4, true), 'red'],
    [counted(null, true), 'none'],
    [other('not_counted'), 'none'],
    [other('cannot_file'), 'none'],
    [other('unavailable'), 'none'],
  ])('%j -> %s', (row, tone) => {
    expect(daysWithoutTone(row)).toBe(tone)
  })
})

describe('meetsDaysWithoutFilter', () => {
  it('counts only counted rows at or above the minimum', () => {
    expect(meetsDaysWithoutFilter(counted(3), 3)).toBe(true)
    expect(meetsDaysWithoutFilter(counted(2), 3)).toBe(false)
    expect(meetsDaysWithoutFilter(counted(null, true), 1)).toBe(false)
    expect(meetsDaysWithoutFilter(other('not_counted'), 0)).toBe(false)
    expect(meetsDaysWithoutFilter(other('cannot_file'), 0)).toBe(false)
    expect(meetsDaysWithoutFilter(other('unavailable'), 0)).toBe(false)
  })
})
