import { describe, it, expect } from 'vitest'
import { validateRawExportWindow, MAX_RAW_EXPORT_DAYS } from './raw-window'

describe('validateRawExportWindow', () => {
  it('accepts a normal range and echoes it', () => {
    expect(validateRawExportWindow('2026-10-01', '2026-10-15')).toEqual({ ok: true, from: '2026-10-01', to: '2026-10-15' })
  })
  it('a single day counts as 1 day', () => {
    expect(validateRawExportWindow('2026-10-01', '2026-10-01').ok).toBe(true)
  })
  it(`accepts exactly ${MAX_RAW_EXPORT_DAYS} days and refuses ${MAX_RAW_EXPORT_DAYS + 1}`, () => {
    expect(validateRawExportWindow('2026-07-01', '2026-10-01').ok).toBe(true) // 93 calendar days, both ends counted
    const over = validateRawExportWindow('2026-07-01', '2026-10-02')
    expect(over.ok).toBe(false)
    if (!over.ok) expect(over.error).toMatch(/93 days/)
  })
  it.each([
    [null, '2026-10-01'], ['2026-10-01', undefined], ['', ''],
  ])('refuses a missing bound (%s, %s)', (a, b) => {
    expect(validateRawExportWindow(a, b).ok).toBe(false)
  })
  it.each(['2026-13-01', '2026-02-30', 'yesterday', '2026-1-1', '2026-10-01T00:00:00Z'])('refuses %s', (bad) => {
    expect(validateRawExportWindow(bad, '2026-10-05').ok).toBe(false)
  })
  it('refuses a reversed range', () => {
    expect(validateRawExportWindow('2026-10-05', '2026-10-01').ok).toBe(false)
  })
})
