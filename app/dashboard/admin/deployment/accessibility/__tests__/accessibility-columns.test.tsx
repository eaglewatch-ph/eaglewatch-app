import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { overdueColumnsFor, submissionColumnsFor } from '../accessibility-columns'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import type { RTColumn } from '@/components/cards/responsive-table'
import type { OverdueRow, SubmissionRow } from '@/lib/accessibility/loader'

const overdueRow = (over: Partial<OverdueRow> = {}): OverdueRow => ({
  id: 'u1', email: 'g1@example.test', accountIds: ['u1'], accountEmails: ['g1@example.test'],
  guardName: 'Test Guard', guardCode: 'G-001', detachmentId: null, detachmentName: null,
  lastSubmittedAt: null, daysOverdue: null, lastNudgedAt: null, emailFailed: false,
  status: 'never', employeeId: 'emp-1', lastSeenAt: null, lastSignInAt: null, lastSignInUnknown: false, ...over,
})
const submissionRow = (over: Partial<SubmissionRow> = {}): SubmissionRow => ({
  id: 'r1', employeeId: 'emp-2', submittedAt: '2026-11-01T00:00:00Z', employeeName: 'Other Guard',
  guardCode: 'G-002', submitterEmail: null, status: 'changed', changedFields: [], ...over,
})
const cell = <T,>(cols: RTColumn<T>[], id: string, row: T) => cols.find((c) => c.id === id)!.render(row, 0)
const cardCell = <T,>(cols: RTColumn<T>[], id: string, row: T) => { const c = cols.find((x) => x.id === id)!; return (c.cardRender ?? c.render)(row, 0) }

// Failure caught: names stayed plain text (staff re-searched the guard by hand), or linked for a deployment-only viewer who is then bounced from HR.
describe('guard names open the HR profile (#2461)', () => {
  it('name links to the employee profile when the viewer can see HR', () => {
    render(<>{cell(overdueColumnsFor({ canViewEmployees: true }), 'guard', overdueRow())}</>)
    expect(screen.getByRole('link', { name: 'Test Guard' }).getAttribute('href'))
      .toBe('/dashboard/admin/human-resources/employees/emp-1')
    render(<>{cell(submissionColumnsFor({ canViewEmployees: true }), 'employee', submissionRow())}</>)
    expect(screen.getByRole('link', { name: 'Other Guard' }).getAttribute('href'))
      .toBe('/dashboard/admin/human-resources/employees/emp-2')
  })

  it('name is plain text when the viewer cannot see HR', () => {
    render(<>{cell(overdueColumnsFor({ canViewEmployees: false }), 'guard', overdueRow())}</>)
    render(<>{cell(submissionColumnsFor({ canViewEmployees: false }), 'employee', submissionRow())}</>)
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.getByText('Test Guard')).toBeTruthy()
    expect(screen.getByText('Other Guard')).toBeTruthy()
  })

  it('a no-account row links via employeeId even with no login id', () => {
    const row = overdueRow({ id: 'emp:emp-9', accountIds: [], accountEmails: [], email: '', status: 'no_account', employeeId: 'emp-9' })
    render(<>{cell(overdueColumnsFor({ canViewEmployees: true }), 'guard', row)}</>)
    expect(screen.getByRole('link', { name: 'Test Guard' }).getAttribute('href'))
      .toBe('/dashboard/admin/human-resources/employees/emp-9')
  })
})

// Failure caught (R1-B5, #2601): the phone layout (the default one) showed only the hint, so a guard who opened the app yesterday and one who
// last opened it months ago read the same; the desktop column prints both dates.
describe('phone card Details show the sign-in and seen dates like the desktop column', () => {
  it('prints the last sign-in and last-seen dates for a Never submitted row, and neither when there are none', () => {
    const cols = overdueColumnsFor({ canViewEmployees: false })
    const { container } = render(<>{cardCell(cols, 'sign_in', overdueRow({ lastSignInAt: '2026-11-01T00:00:00Z', lastSeenAt: '2026-11-20T00:00:00Z' }))}</>)
    expect(container.textContent).toContain(`Signed in ${formatTimestampDatePHT('2026-11-01T00:00:00Z')}`)
    expect(container.textContent).toContain(`seen ${formatTimestampDatePHT('2026-11-20T00:00:00Z')}`)
    const bare = render(<>{cardCell(cols, 'sign_in', overdueRow())}</>)
    expect(bare.container.textContent).not.toMatch(/Signed in \w|seen \w/)
  })
})
