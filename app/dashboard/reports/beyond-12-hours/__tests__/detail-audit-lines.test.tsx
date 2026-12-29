import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

// The detail page shows who last edited and who last reopened (with the stored reason). "Edited" comes from edited_at + updated_by only: a
// reopen also bumps updated_at, so updated_at alone must never read as an edit.
const m = vi.hoisted(() => ({ view: vi.fn() }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') }, redirect: () => { throw new Error('redirect') } }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/beyond-12/read', () => ({ getBeyond12ForView: m.view }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/components/beyond-12/AckChips', () => ({ default: () => null }))
vi.mock('@/components/beyond-12/SendTextCard', () => ({ default: () => null }))
vi.mock('@/lib/beyond-12/text', () => ({ buildReportText: () => 'text' }))
vi.mock('@/lib/beyond-12/recipients', () => ({ beyond12Recipients: () => [] }))
vi.mock('@/components/datetime/PhtDateTime', () => ({ PhtDateTime: ({ value }: { value: string }) => <span>{value}</span> }))

import Beyond12HoursDetailPage from '../[id]/page'

const ID = '44444444-4444-4444-8444-444444444444'
function viewOf(row: Record<string, unknown> = {}, audit: { editedByName: string | null; reopenedByName: string | null } = { editedByName: null, reopenedByName: null }) {
  return {
    row: {
      id: ID, filed_via: 'supervisor', report_type: 'beyond_12_hours', review_status: 'pending', stage: 'final', created_at: '2026-11-14T00:00:00Z',
      incident_date: '2026-11-14', shift: 'night', post_assigned: 'Gate', regular_end_at: null, time_out_at: null, recalled_at: null, recalled_time_in_at: null,
      recalled_duty_end_at: null, unmanned_from_at: null, recalled_guard_id: null, hazard_pay: null, reported_by_name: null, reason: null,
      deployment_ack_at: null, manhour_ack_at: null, updated_at: '2026-11-16T10:00:00Z',
      updated_by: null, edited_at: null, reopened_by: null, reopened_at: null, reopen_reason: null, initial_reminder_at: null, ...row,
    },
    guardName: 'Guard', recalledGuardName: null, detachmentName: 'Site', ackNames: { deployment: null, manhour: null }, audit,
    report: {}, updatedAt: '2026-11-16T10:00:00Z', canEdit: false, canAck: [], canReopen: false, darHours: null as { counted: number; onDuty: number; note: 'closed' | 'counted' | 'waiting' | 'not_updated' | null } | null,
  }
}
async function renderPage(view: unknown) {
  m.view.mockResolvedValue(view)
  render(await Beyond12HoursDetailPage({ params: Promise.resolve({ id: ID }), searchParams: Promise.resolve({}) }))
}
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('Beyond 12 detail page: edit and reopen lines', () => {
  it('shows neither line for a report that was only filed (a changed updated_at alone is not an edit)', async () => {
    await renderPage(viewOf())
    expect(screen.queryByTestId('last-edited')).toBeNull()
    expect(screen.queryByTestId('reopened-note')).toBeNull()
  })

  it('shows who edited last and when', async () => {
    await renderPage(viewOf({ updated_by: 'u2', edited_at: '2026-11-16T09:00:00Z' }, { editedByName: 'Sam Supervisor', reopenedByName: null }))
    expect(screen.getByTestId('last-edited').textContent).toBe('Last edited by Sam Supervisor · 2026-11-16T09:00:00Z')
  })

  it('says "someone" when the editor\'s name cannot be read', async () => {
    await renderPage(viewOf({ updated_by: 'u2', edited_at: '2026-11-16T09:00:00Z' }))
    expect(screen.getByTestId('last-edited').textContent).toContain('Last edited by someone')
  })

  it('shows who reopened, when, and the stored reason as plain text', async () => {
    await renderPage(viewOf({ reopened_by: 'u3', reopened_at: '2026-11-16T11:00:00Z', reopen_reason: 'Wrong <b>shift</b> recorded' }, { editedByName: null, reopenedByName: 'Dana Admin' }))
    const note = screen.getByTestId('reopened-note')
    expect(note.textContent).toBe('Reopened by Dana Admin · 2026-11-16T11:00:00Z: Wrong <b>shift</b> recorded')
    expect(note.querySelector('b')).toBeNull()
  })

  it('a reopen whose reopener has no readable name still shows, as "someone"', async () => {
    await renderPage(viewOf({ reopened_by: null, reopened_at: '2026-11-16T11:00:00Z', reopen_reason: 'Typo in the post name' }))
    expect(screen.getByTestId('reopened-note').textContent).toContain('Reopened by someone')
  })
})

// Approvers decide on this page: it must say what pay counts now, and never claim a change that has not happened.
describe('Beyond 12 detail page: counted hours of the DAR record', () => {
  const withHours = (note: string | null) => ({ ...viewOf(), darHours: { counted: 12, onDuty: 16.6, note } })

  it.each([
    ['waiting', 'The extra time counts once Post Deployment and Manhour both acknowledge this report.'],
    ['counted', 'The approved extra time is counted.'],
    ['not_updated', 'These hours have not been updated yet. An admin can press Recalculate deviations on the Manpower Deviation page for this site.'],
    ['closed', 'The pay period for this day is closed.'],
  ])('%s', async (note, line) => {
    await renderPage(withHours(note))
    const text = screen.getByTestId('counted-hours').textContent
    expect(text).toContain('12 h of 16.6 h on duty')
    expect(text).toContain(line)
  })

  it('shows the hours with no claim when it cannot tell', async () => {
    await renderPage(withHours(null))
    expect(screen.getByTestId('counted-hours').textContent).toBe('Hours counted12 h of 16.6 h on duty')
  })

  it('shows nothing when there is no readable DAR record', async () => {
    await renderPage(viewOf())
    expect(screen.queryByTestId('counted-hours')).toBeNull()
  })
})
