// lib/mcdo-stores/import/reminder.test.ts
import { describe, it, expect } from 'vitest'
import { decideReminder, buildReminderMessage, parseStaleDays, parseRenudgeDays, daysBetween } from '@/lib/mcdo-stores/import/reminder'

describe('parseStaleDays / parseRenudgeDays', () => {
  it('defaults on empty/invalid', () => {
    expect(parseStaleDays(null)).toBe(90)
    expect(parseStaleDays('')).toBe(90)
    expect(parseStaleDays('abc')).toBe(90)
    expect(parseRenudgeDays(undefined)).toBe(14)
  })
  it('parses + clamps', () => {
    expect(parseStaleDays('30')).toBe(30)
    expect(parseStaleDays('0')).toBe(1)
    expect(parseStaleDays('99999')).toBe(3650)
    expect(parseRenudgeDays('7')).toBe(7)
  })
})

describe('daysBetween', () => {
  it('counts whole days noon-anchored', () => {
    expect(daysBetween('2026-01-01', '2026-01-01')).toBe(0)
    expect(daysBetween('2026-01-01', '2026-04-01')).toBe(90)
    expect(daysBetween('2026-04-01', '2026-01-01')).toBe(-90)
  })
})

describe('decideReminder', () => {
  const base = { staleDays: 90, renudgeDays: 14 }
  it('fires + flags neverImported when no import exists', () => {
    const d = decideReminder({ ...base, latestCommittedAt: null, today: '2026-07-01', lastNudgeDate: '' })
    expect(d.neverImported).toBe(true)
    expect(d.daysSinceImport).toBeNull()
    expect(d.fire).toBe(true)
  })
  it('does not fire under the staleness threshold', () => {
    const d = decideReminder({ ...base, latestCommittedAt: '2026-06-01', today: '2026-07-01', lastNudgeDate: '' })
    expect(d.daysSinceImport).toBe(30)
    expect(d.fire).toBe(false)
  })
  it('fires on the first day it crosses the threshold', () => {
    const d = decideReminder({ ...base, latestCommittedAt: '2026-04-02', today: '2026-07-01', lastNudgeDate: '' })
    expect(d.daysSinceImport).toBe(90)
    expect(d.fire).toBe(true)
  })
  it('suppresses within the re-nudge window', () => {
    const d = decideReminder({ ...base, latestCommittedAt: '2026-01-01', today: '2026-07-01', lastNudgeDate: '2026-06-25' })
    expect(d.fire).toBe(false)
  })
  it('re-nudges after the interval elapses', () => {
    const d = decideReminder({ ...base, latestCommittedAt: '2026-01-01', today: '2026-07-01', lastNudgeDate: '2026-06-10' })
    expect(d.fire).toBe(true)
  })
})

describe('buildReminderMessage', () => {
  it('never-imported copy', () => {
    const m = buildReminderMessage({ fire: true, neverImported: true, daysSinceImport: null })
    expect(m.title).toMatch(/not yet imported/i)
  })
  it('stale copy includes the day count', () => {
    const m = buildReminderMessage({ fire: true, neverImported: false, daysSinceImport: 120 })
    expect(m.body).toContain('120 days')
  })
})

import { phtDateOf } from '@/lib/datetime/pht'
describe('the commit date handed to decideReminder is a PHT date (#2259)', () => {
  it('a commit late in the UTC day counts as the next PHT day', () => {
    const committedAt = '2026-08-01T17:00:00Z' // 02 Aug, 01:00 PHT
    expect(phtDateOf(committedAt)).toBe('2026-08-02')
    const base = { staleDays: 90, renudgeDays: 14, lastNudgeDate: '' }
    // 90 days after 2 Aug is 31 Oct: not due on 30 Oct (a UTC slice would have fired a day early)
    expect(decideReminder({ ...base, latestCommittedAt: phtDateOf(committedAt), today: '2026-10-30' }).fire).toBe(false)
    expect(decideReminder({ ...base, latestCommittedAt: phtDateOf(committedAt), today: '2026-10-31' }).fire).toBe(true)
  })
})
