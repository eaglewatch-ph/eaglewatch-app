import { describe, it, expect } from 'vitest'
import { splitLocalDateTime, joinLocalDateTime } from './split-local'

describe('split/join local datetime', () => {
  it('splits a full local datetime', () => {
    expect(splitLocalDateTime('2026-06-12T14:30')).toEqual({ date: '2026-06-12', time: '14:30' })
  })
  it('handles empty/undefined', () => {
    expect(splitLocalDateTime('')).toEqual({ date: '', time: '' })
    expect(splitLocalDateTime(undefined)).toEqual({ date: '', time: '' })
  })
  it('truncates seconds in time', () => {
    expect(splitLocalDateTime('2026-06-12T14:30:00')).toEqual({ date: '2026-06-12', time: '14:30' })
  })
  it('joins date + time, defaulting time to midnight', () => {
    expect(joinLocalDateTime('2026-06-12', '14:30')).toBe('2026-06-12T14:30')
    expect(joinLocalDateTime('2026-06-12', '')).toBe('2026-06-12T00:00')
    expect(joinLocalDateTime('', '14:30')).toBe('')
  })
})
