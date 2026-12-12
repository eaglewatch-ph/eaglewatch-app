import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { GuardNameLink, StoreCellLinks, SupervisorLink } from '../ExamSummaryClient'
import type { ExamGuardRow } from '@/lib/client-exams/types'

// Every destination here is an admin-gated route, so none of these links may
// render for an SA — they'd only bounce off the gate. That gate is the whole
// contract of these components, and it is one boolean; these tests pin it, and
// pin that the SA sees the SAME TEXT, not a degraded version of it.

const row = { employeeId: 'e1', fullName: 'Dela Cruz, Juan', guardCode: 'EW-1234' } as ExamGuardRow

const REFS = [
  { id: 'd1', name: 'McDo Eastwood' },
  { id: 'd2', name: 'McDo Blueridge' },
]

describe('GuardNameLink', () => {
  it('links an admin to the guard profile, opened on the Training tab', () => {
    render(<GuardNameLink row={row} isAdmin />)
    expect(screen.getByRole('link').getAttribute('href')).toBe(
      '/dashboard/admin/human-resources/employees/e1?tab=training',
    )
  })

  // Two adjacent links would have overlapping `before:` hit-slops and the code
  // would steal taps aimed at the end of the name. One link, both runs of text.
  it('puts the guard code INSIDE the name link, as a single target', () => {
    const { container } = render(<GuardNameLink row={row} isAdmin />)
    const links = container.querySelectorAll('a')
    expect(links).toHaveLength(1)
    expect(links[0].textContent).toBe('Dela Cruz, JuanEW-1234')
  })

  it('renders plain text for an SA — same text, no link', () => {
    const { container } = render(<GuardNameLink row={row} isAdmin={false} />)
    expect(container.querySelectorAll('a')).toHaveLength(0)
    expect(container.textContent).toBe('Dela Cruz, JuanEW-1234')
  })

  it('omits the code entirely when the guard has none', () => {
    const noCode = { ...row, guardCode: null } as ExamGuardRow
    const { container } = render(<GuardNameLink row={noCode} isAdmin />)
    expect(container.textContent).toBe('Dela Cruz, Juan')
  })
})

describe('StoreCellLinks', () => {
  it('gives a fixed reliever one link per store, each on the manhours tab', () => {
    const { container } = render(<StoreCellLinks refs={REFS} isAdmin />)
    const hrefs = [...container.querySelectorAll('a')].map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual([
      '/dashboard/admin/clients/detachments/d1?tab=manhours',
      '/dashboard/admin/clients/detachments/d2?tab=manhours',
    ])
    expect(container.textContent).toBe('McDo Eastwood / McDo Blueridge')
  })

  it('renders the same text, unlinked, for an SA', () => {
    const { container } = render(<StoreCellLinks refs={REFS} isAdmin={false} />)
    expect(container.querySelectorAll('a')).toHaveLength(0)
    expect(container.textContent).toBe('McDo Eastwood / McDo Blueridge')
  })

  it('leaves the unassigned placeholder as text — there is nothing to open', () => {
    const { container } = render(
      <StoreCellLinks refs={[{ id: null, name: '— unassigned —' }]} isAdmin />,
    )
    expect(container.querySelectorAll('a')).toHaveLength(0)
    expect(container.textContent).toBe('— unassigned —')
  })
})

describe('SupervisorLink', () => {
  it('links an admin to the SA’s own 201 profile', () => {
    render(<SupervisorLink supervisorId="s1" name="Puleya, Pugufo E." isAdmin />)
    expect(screen.getByRole('link', { name: 'Puleya, Pugufo E.' })).toHaveAttribute(
      'href',
      '/dashboard/admin/human-resources/employees/s1',
    )
  })

  it('renders plain text for an SA', () => {
    const { container } = render(
      <SupervisorLink supervisorId="s1" name="Puleya, Pugufo E." isAdmin={false} />,
    )
    expect(container.querySelectorAll('a')).toHaveLength(0)
    expect(container.textContent).toBe('Puleya, Pugufo E.')
  })

  // The Unassigned bucket is a grouping, not a person — there is no record.
  it('leaves the unassigned group header unlinked even for an admin', () => {
    const { container } = render(<SupervisorLink supervisorId={null} name="Unassigned" isAdmin />)
    expect(container.querySelectorAll('a')).toHaveLength(0)
    expect(container.textContent).toBe('Unassigned')
  })
})
