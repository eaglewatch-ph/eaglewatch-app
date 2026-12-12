import { describe, it, expect } from 'vitest'
import { SUMMARY_SECTIONS, summaryMetricKeys } from './summary-rows'
import { METRIC_COVERAGE } from './coverage'

// Deployment Statistics PR 3: the roster import files its returns to duty as movements, so they are in
// Movement in. Only the returns it could not file (no detachment on record) are still "unfiled" and still
// overlap Movement in — the copy must say exactly that, not "the import's returns overlap".

const rows = SUMMARY_SECTIONS.flatMap((s) => s.rows)
const unfiled = rows.find((r) => r.id === 'status_unfiled')!
const unfiledDuty = rows.find((r) => r.id === 'status_unfiled_duty')!

describe('the Borrowed guard loans section (PR 4b)', () => {
  const section = SUMMARY_SECTIONS.find((s) => s.id === 'loans')!
  it('sits right after the movement section and reads the two app-only figures', () => {
    const ids = SUMMARY_SECTIONS.map((s) => s.id)
    expect(ids.indexOf('loans')).toBe(ids.indexOf('movement') + 1)
    expect(section.title).toBe('Borrowed guard loans (app only)')
    expect(section.rows.map((r) => [r.id, r.op, r.terms])).toEqual([
      ['loans_started', 'sum', [{ metricKey: 'loans_started', dim: 'total' }]],
      ['loans_returned', 'sum', [{ metricKey: 'loans_returned', dim: 'total' }]],
    ])
    for (const r of section.rows) {
      expect(r.appHref).toBe('/dashboard/admin/deployment/guard-movement/borrowed')
      expect(r.appLabel).toBe('Borrowed Guards')
      expect(r.hint).toMatch(/not part of Movement in/i)
    }
  })
  it('the Loans started hint says a loan is counted on its out date', () => {
    expect(section.rows.find((r) => r.id === 'loans_started')?.hint).toContain('A loan is counted on the day it started (its out date).')
  })
  it('the registry feeds both keys to the page load', () => {
    expect(summaryMetricKeys()).toEqual(expect.arrayContaining(['loans_started', 'loans_returned']))
  })
})

describe('unfiled-row copy after the import files its returns', () => {
  it('the "where from" note says filed returns are in Movement in and only unfiled ones overlap', () => {
    const note = unfiled.sourceNote ?? ''
    expect(note).toContain('filed as a movement is counted in Movement in')
    expect(note).toContain('could not file')
    expect(note).toContain('counted twice')
    expect(note).not.toContain('A return to duty the roster import made is both an unfiled change')
    expect(unfiledDuty.sourceNote).toBe(unfiled.sourceNote)
    expect(note).toContain('A loan returned by the nightly job, or by the Return now button, is filed as a movement and does not appear here')
    expect(note).toContain('counted in Loans started and Loans returned')
    expect(note).toContain('not as movements in or out')
    expect(note).not.toContain('Return now button is still counted here')
    expect(note).toContain("guard where they are, and the admin's later manual fix shows up here as an unfiled change")
  })

  it('the row hints no longer claim every import return overlaps Movement in', () => {
    expect(unfiled.hint).toContain('filed as movements are in Movement in')
    expect(unfiled.hint).toContain('could not file')
    expect(unfiled.hint).not.toContain('Its returns to duty overlap Movement in')
    expect(unfiledDuty.hint).toContain('could not file')
    expect(unfiledDuty.hint).toContain('Returns it filed are in Movement in only')
  })

  it('the coverage notes agree', () => {
    expect(METRIC_COVERAGE.movement_in.note).toContain('filed as a movement')
    expect(METRIC_COVERAGE.movement_in.note).toContain('ARE counted here, as ≈')
    expect(METRIC_COVERAGE.status_change_unfiled.note).toContain('filed as movements are counted in Movement in and not here')
    expect(METRIC_COVERAGE.status_change_unfiled.note).toContain('never add the two')
    const unfiledNote = METRIC_COVERAGE.status_change_unfiled.note ?? ''
    expect(unfiledNote).toContain('A loan that ends, by the nightly job or by the Return now button, is returned as a filed movement, so it is not counted here either')
    expect(unfiledNote).toContain('Returns pressed before the button was fixed (2026-11, PR 4b) stay counted here')
    expect(unfiledNote).not.toContain('Return now button is still counted here')
    expect(unfiledNote).not.toContain('still counted here as an unfiled change')
    expect(unfiledNote).toContain("guard where they are, and the admin's later manual fix shows up here as an unfiled change")
    expect(unfiledNote).toContain('Loans started and Loans returned')
  })
})
