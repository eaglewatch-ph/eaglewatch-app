import { describe, it, expect } from 'vitest'
import {
  buildAdminFatigueAlert,
  buildSupervisorFatigueDigests,
  fatigueLine,
  shortDatePHT,
} from '@/lib/fatigue/fatigue-digest'
import { streakStartDate, type FatigueRow, type FiredAlert } from '@/lib/fatigue/fatigue-rules'
import { parseDigestBody } from '@/lib/notifications/parse-digest'

function row(over: Partial<FatigueRow> = {}): FatigueRow {
  const streak = over.streak ?? 14
  const latestWorkDate = over.latestWorkDate ?? '2026-08-18'
  return {
    guardId: 'g1', detachmentId: 'd1', latestWorkDate, streak, shift: 'day',
    evidence: 'rested', guardName: 'Zugu Guse, Vobadi', detachmentName: 'A&F MOA',
    streakStart: streakStartDate(latestWorkDate, streak),
    ...over,
  }
}
const fired = (over: Partial<FiredAlert> = {}): FiredAlert =>
  ({ ...row(over), escalation: over.escalation ?? false })

describe('shortDatePHT', () => {
  it('renders a compact calendar date, stable in any host timezone', () => {
    expect(shortDatePHT('2026-08-01')).toMatch(/Aug.*1|1.*Aug/)
  })
})

describe('fatigueLine', () => {
  it('uses the shared streak wording and dates the unfiled day off', () => {
    const line = fatigueLine(row({ streak: 18, evidence: 'unfiled_off' }))
    // 18 days ending Aug 18 began Aug 1: the day off that was not filed is Jul 31, and the count is exact.
    expect(line).toContain('18 consecutive days · no duty Jul 31 (day off, not filed)')
    expect(line).not.toContain('18+')
  })

  it('omits the caveat when the start is proven', () => {
    const line = fatigueLine(row({ streak: 18, evidence: 'rested' }))
    expect(line).toContain('18 consecutive days')
    expect(line).not.toContain('+ consecutive')
    expect(line).not.toContain('not filed')
  })

  it('parses back into a structured digest row', () => {
    const items = parseDigestBody(fatigueLine(row({ streak: 18 })))
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ kind: 'doc', name: 'Zugu Guse, Vobadi' })
  })
})

describe('buildAdminFatigueAlert', () => {
  it('returns null with nothing fired — no "nothing to report" mail', () => {
    expect(buildAdminFatigueAlert([])).toBeNull()
  })

  it('separates new crossings from continuing streaks', () => {
    const out = buildAdminFatigueAlert([
      fired({ guardId: 'a', guardName: 'New, Guard', streak: 14 }),
      fired({ guardId: 'b', guardName: 'Old, Guard', streak: 21, escalation: true }),
    ])!
    expect(out.body).toContain('— Newly at 14+ days —')
    expect(out.body).toContain('— Still working since the last alert —')
    // New crossings read first.
    expect(out.body.indexOf('Newly at')).toBeLessThan(out.body.indexOf('Still working'))
  })

  it('omits a section that has no rows', () => {
    const out = buildAdminFatigueAlert([fired({ streak: 14 })])!
    expect(out.body).toContain('— Newly at 14+ days —')
    expect(out.body).not.toContain('Still working since the last alert')
  })

  it('carries the site inline and stays ONE header level deep', () => {
    // Both renderers style every `— X —` identically, so a nested second level
    // would read as a sibling and destroy the hierarchy rather than add one.
    const out = buildAdminFatigueAlert([
      fired({ guardId: 'a', detachmentId: 'd1', detachmentName: 'A&F MOA' }),
      fired({ guardId: 'b', detachmentId: 'd2', detachmentName: 'Store 149' }),
    ])!
    expect(out.body).toContain('A&F MOA')
    expect(out.body).toContain('Store 149')
    expect(out.body).not.toContain('— A&F MOA —')
    const headers = parseDigestBody(out.body).filter((i) => i.kind === 'header')
    expect(headers).toHaveLength(1)
  })

  it('does NOT repeat the site on the supervisor digest — it is already per-site', () => {
    const out = buildSupervisorFatigueDigests([row({ streak: 18 })]).get('d1')!
    expect(out.body).not.toContain('A&F MOA')
  })

  it('titles with the count and surfaces a severe worst case', () => {
    const one = buildAdminFatigueAlert([fired({ streak: 14 })])!
    expect(one.title).toContain('1 guard at 14+ consecutive duty days')
    expect(one.title).not.toContain('worst')

    const bad = buildAdminFatigueAlert([fired({ streak: 30 })])!
    expect(bad.title).toContain('worst 30')
  })

  it('caps by GUARDS and reports the overflow, never ending on a dangling header', () => {
    const many = Array.from({ length: 130 }, (_, i) =>
      fired({ guardId: `g${i}`, detachmentId: `d${i}`, detachmentName: `Site ${i}` }))
    const out = buildAdminFatigueAlert(many)!
    const items = parseDigestBody(out.body)
    expect(items.filter((i) => i.kind === 'doc')).toHaveLength(100)
    expect(out.body).toContain('…and 30 more guards')
    expect(items[items.length - 1].kind).not.toBe('header')
  })
})

describe('buildSupervisorFatigueDigests', () => {
  it('gives each detachment its own digest', () => {
    const out = buildSupervisorFatigueDigests([
      row({ guardId: 'a', detachmentId: 'd1' }),
      row({ guardId: 'b', detachmentId: 'd2' }),
    ])
    expect([...out.keys()].sort()).toEqual(['d1', 'd2'])
  })

  // Failure caught: a supervisor's digest wording a filed absence differently from a blank day, which gives the absence away.
  it('words a filed absence, a blank day and a long break identically; the admin alert keeps the difference', () => {
    const body = (evidence: FatigueRow['evidence']) => buildSupervisorFatigueDigests([row({ evidence })]).get('d1')!.body
    expect(body('unfiled_off')).toBe(body('absent'))
    expect(body('filing_gap')).toBe(body('absent'))
    expect(body('after_break')).toBe(body('absent'))
    expect(body('absent')).toContain('14 consecutive days · no duty Aug 4 — since')
    expect(buildAdminFatigueAlert([fired({ evidence: 'unfiled_off' })])!.body).toContain('no duty Aug 4 (day off, not filed)')
  })

  it('splits urgent from watch, urgent first', () => {
    const out = buildSupervisorFatigueDigests([
      row({ guardId: 'a', streak: 18 }),
      row({ guardId: 'b', streak: 9, guardName: 'Watch, Guard' }),
    ]).get('d1')!
    expect(out.body).toContain('— Needs action (14+ days) —')
    expect(out.body).toContain('— Watch list (7-13 days) —')
    expect(out.body.indexOf('Needs action')).toBeLessThan(out.body.indexOf('Watch list'))
    expect(out.title).toBe('1 guard at 14+ consecutive days, 1 approaching')
  })

  it('titles a watch-only site without implying anyone is over the line', () => {
    const out = buildSupervisorFatigueDigests([row({ streak: 9 })]).get('d1')!
    expect(out.title).toBe('1 guard approaching 14 consecutive days')
    expect(out.body).not.toContain('Needs action')
  })

  it('skips rows with no detachment — there is no supervisor to route them to', () => {
    expect(buildSupervisorFatigueDigests([row({ detachmentId: null })]).size).toBe(0)
  })

  it('produces nothing for a detachment whose guards are all below the watch floor', () => {
    expect(buildSupervisorFatigueDigests([row({ streak: 3 })]).size).toBe(0)
  })
})
