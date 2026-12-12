import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import ComplianceMatrix from '../ComplianceMatrix'
import { groupCellsByAssignment, type ComplianceCell } from '@/lib/post-inspections/compliance'

// Due gate in the matrix: a shift that has ended is banded; one that is running keeps its
// live count (clickable, neutral, "in progress"); one that has not started and has nothing
// filed shows "—" and cannot be clicked.

const D = '2026-07-10'
const at = (hm: string) => ({ nowMs: Date.parse(`${D}T${hm}:00+08:00`), windows: [] })
const cell = (over: Partial<ComplianceCell>): ComplianceCell => ({
  assignment_id: 'a-ds', supervisory_post_id: 'sp1', area_code: 'T1', area_name: 'Tower 1',
  shift: 'DS', day: D, filed: 0, required: 4, supervisor_employee_id: 'e1',
  supervisor_name: 'Juan Cruz', dar_filed: true, ...over,
})

afterEach(cleanup)

function show(cells: ComplianceCell[], hm: string, onCellClick = vi.fn()) {
  render(<ComplianceMatrix rows={groupCellsByAssignment(cells)} today={D} clock={at(hm)}
    supervisorFilter={null} onCellClick={onCellClick} />)
  return onCellClick
}

describe('ComplianceMatrix due gate', () => {
  it("today's DS at 12:00 with 2 filings shows 2/4, neutral, and is clickable", () => {
    const onClick = show([cell({ filed: 2 })], '12:00')
    const btn = screen.getByRole('button', { name: /T1 2026-07-10 .* 2\/4 · in progress/ })
    expect(btn.textContent).toContain('2/4')
    expect(btn.textContent).toContain('in progress')
    expect(btn.className).toContain('border-dashed')
    expect(btn.className).not.toContain('bg-gray-800')
    fireEvent.click(btn)
    expect(onClick).toHaveBeenCalledWith('a-ds', D)
  })
  it("today's DS at 12:00 with 0 filed is in progress, never the dark zero band", () => {
    show([cell({ filed: 0 })], '12:00')
    const btn = screen.getByRole('button')
    expect(btn.className).not.toContain('bg-gray-800')
    expect(btn.textContent).toContain('0/4')
  })
  it("today's NS at 10:00 with 0 filed shows an inert dash", () => {
    show([cell({ assignment_id: 'a-ns', shift: 'NS', filed: 0 })], '10:00')
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText('—', { selector: 'div' })).toBeTruthy()
  })
  it('an ended shift is banded and not marked in progress', () => {
    show([cell({ filed: 0 })], '18:30')
    const btn = screen.getByRole('button')
    expect(btn.className).toContain('bg-gray-800')
    expect(btn.textContent).not.toContain('in progress')
  })
})
