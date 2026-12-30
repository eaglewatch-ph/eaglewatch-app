import React from 'react'
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

// The roster shell around the sections is the real RosterTable; only its heavy children are stubbed.
const onDutyListed = vi.fn()
vi.mock('../RosterSections', () => ({
  arrivalNeedsSoundoff: () => false,
  OnDutySection: ({ guards }: { guards: unknown[] }) => { onDutyListed(guards.length); return null },
  OutSection: () => null,
  OnLeaveSection: () => null,
}))
vi.mock('../ManpowerSummaryStrip', () => ({ default: () => null }))
vi.mock('../RosterRealtime', () => ({ default: () => null }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/forms/RequestBackToDutyForm', () => ({ default: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import RosterTable from '../RosterTable'
import { staffCounts, type StaffRow } from '@/lib/staffing/on-duty'

function guard(id: string, status: string, effectiveStatus: string | null = null) {
  return {
    id, fullName: `Guard ${id}`, guardCode: id, position: null, roleLabel: null, status, effectiveStatus,
    effectiveSourceLeaveType: null, derivedStatus: 'active', leaveType: null, leaveStart: null, leaveEnd: null,
    latest3rdDayStatus: null, latest3rdDayDate: null, latestBackToDutyStatus: null, contactNumber: null,
    contactNumbers: [], city: null, residence: null, height: null, age: null, education: null, startDate: null,
    endDate: null, reason: null, remarks: null, remarksUpdatedAt: null, detachmentId: 'd1', detachmentName: 'Det One',
  }
}

afterEach(() => { cleanup(); vi.clearAllMocks() })

// The page computes the header with the SAME rule and inputs as the matrix (staffCounts: D3 + overdue flip +
// SA only at the main office) and hands the numbers down; the section still LISTS every row.
const MAIN_OFFICE = 'office'

describe('RosterTable On Duty header count (D3/D4)', () => {
  it('shows the page-supplied counts (SA at a client detachment not counted, SA at the main office counted), lists every row', () => {
    const guards = [
      guard('a', 'on_duty'),
      guard('b', 'borrowed'),
      guard('c', 'issued_assignment_order'),
      guard('d', 'issued_assignment_order'),
      guard('e', 'assignment_order'),                    // listed, but neither on duty nor incoming
      guard('f', 'on_duty', 'awol_unverified'),          // overdue flip → Out Guards, not here
      guard('sa-client', 'on_duty'),                     // an SA at a client detachment
      guard('sa-office', 'on_duty'),                     // an SA at the main office
    ]
    const staff: StaffRow[] = [
      { id: 'a', detachment_id: 'd1', employee_type: 'guard', status: 'on_duty' },
      { id: 'b', detachment_id: 'd1', employee_type: 'guard', status: 'borrowed' },
      { id: 'c', detachment_id: 'd1', employee_type: 'guard', status: 'issued_assignment_order' },
      { id: 'd', detachment_id: 'd1', employee_type: 'guard', status: 'issued_assignment_order' },
      { id: 'e', detachment_id: 'd1', employee_type: 'guard', status: 'assignment_order' },
      { id: 'f', detachment_id: 'd1', employee_type: 'guard', status: 'on_duty' },
      { id: 'sa-client', detachment_id: 'd1', employee_type: 'sa', status: 'on_duty' },
      { id: 'sa-office', detachment_id: MAIN_OFFICE, employee_type: 'sa', status: 'on_duty' },
    ]
    const onDutyCounts = staffCounts(staff, { overdueIds: new Set(['f']), mainOfficeId: MAIN_OFFICE })
    expect(onDutyCounts).toEqual({ onDuty: 3, incoming: 2 }) // a, b, sa-office; c, d
    render(
      <RosterTable userId="u1"
        detachmentId="d1" detachmentName="Det One" relieverRatio="4:1" guards={guards as never}
        counts={{ roster: 8, onLeave: 0, absent: 0, authorizedToday: 2 }} onDutyCounts={onDutyCounts} effectiveIsAdmin={false}
        matrix={{} as never} reportDate="2026-10-07"
      />,
    )
    const header = screen.getByText('On Duty Guards').closest('[aria-expanded]') as HTMLElement
    expect(header).toHaveTextContent('On Duty Guards(3)')
    expect(header).toHaveTextContent('incoming 2')
    // The section still lists the order-holders and both SAs (a, b, c, d, e, sa-client, sa-office).
    expect(onDutyListed).toHaveBeenCalledWith(7)
  })

  it('shows no "incoming" chip when nobody is incoming', () => {
    render(
      <RosterTable userId="u1"
        detachmentId="d1" detachmentName="Det One" relieverRatio="4:1" guards={[guard('a', 'on_duty')] as never}
        counts={{ roster: 1, onLeave: 0, absent: 0, authorizedToday: 1 }} onDutyCounts={{ onDuty: 1, incoming: 0 }} effectiveIsAdmin={false}
        matrix={{} as never} reportDate="2026-10-07"
      />,
    )
    const header = screen.getByText('On Duty Guards').closest('[aria-expanded]') as HTMLElement
    expect(header).toHaveTextContent('On Duty Guards(1)')
    expect(header).not.toHaveTextContent('incoming')
  })
})

describe('RosterTable header actions on a phone', () => {
  // Failure caught: a phone user loses a report, or its menu entry drifts from the desktop button.
  it('one detachment in scope: the "Export & print" menu holds the four actions, linked as the desktop buttons are', () => {
    render(
      <RosterTable userId="u1"
        detachmentId="d1" detachmentName="Det One" relieverRatio="4:1" guards={[] as never}
        counts={{ roster: 0, onLeave: 0, absent: 0, authorizedToday: 0 }} onDutyCounts={{ onDuty: 0, incoming: 0 }} effectiveIsAdmin={false}
        matrix={{} as never} reportDate="2026-10-07" scopeDetachmentId="d1"
      />,
    )
    const attrs = (el: Element) => ['href', 'target', 'rel', 'download', 'title'].map((a) => el.getAttribute(a))
    const names = ['Print 201 Report', 'Medical 201', 'Download Excel']
    const desktop = names.map((name) => attrs(screen.getByRole('link', { name })))
    fireEvent.keyDown(screen.getByRole('button', { name: 'Export & print' }), { key: 'Enter' })
    expect(screen.getAllByRole('menuitem').map((i) => i.textContent)).toEqual(['Export CSV', ...names])
    expect(names.map((name) => attrs(screen.getByRole('menuitem', { name })))).toEqual(desktop)
  })
})
