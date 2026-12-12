// lib/experience/window.test.ts
import { describe, it, expect } from 'vitest'
import { experienceWindow } from './window'

const TODAY = '2026-07-21'

describe('experienceWindow', () => {
  it('defaults to the last 30 days when no preset/range is given', () => {
    const w = experienceWindow(TODAY, {})
    expect(w.start).toBe('2026-06-22')
    expect(w.end).toBe(TODAY)
    expect(w.label).toBe('Last 30 days')
  })

  it('honors a 7d preset', () => {
    const w = experienceWindow(TODAY, { preset: '7d' })
    expect(w.start).toBe('2026-07-15')
    expect(w.end).toBe(TODAY)
    expect(w.label).toBe('Last 7 days')
  })

  it('a custom from/to range wins over the preset', () => {
    const w = experienceWindow(TODAY, { from: '2026-01-01', to: '2026-01-31', preset: '7d' })
    expect(w.start).toBe('2026-01-01')
    expect(w.end).toBe('2026-01-31')
    expect(w.label).toBe('2026-01-01 → 2026-01-31')
  })
})
