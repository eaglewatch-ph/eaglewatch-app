import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

// "File discipline case" calls fileDisciplineCase -> requireAdminSectionEdit('deployment'), the same
// right as the menu's canEdit, so a deployment viewer must not be offered an item the server denies.
// Reading an already-filed case stays available (the Discipline workbench has its own view gate).
vi.mock('../../actions', () => ({}))
// Render the menu content inline: Radix opens it on pointer events jsdom does not synthesise.
vi.mock('@/components/ui/dropdown-menu', () => {
  const Pass = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  const Item = ({ children, onClick, onSelect }: { children?: React.ReactNode; onClick?: () => void; onSelect?: (e: Event) => void }) => (
    <button type="button" onClick={() => { onClick?.(); onSelect?.(new Event('select')) }}>{children}</button>
  )
  return {
    DropdownMenu: Pass, DropdownMenuTrigger: Pass, DropdownMenuContent: Pass, DropdownMenuItem: Item,
    DropdownMenuSeparator: () => <hr />, DropdownMenuLabel: Pass,
  }
})

import RowActionsMenu from '../RowActionsMenu'
import type { ActiveRow } from '../ActiveNoticesClient'

const row = (linkedIas: ActiveRow['linkedIas']): ActiveRow => ({
  id: 'c1', employeeId: 'e1', detachmentId: 'd1', name: 'Guard One', guardCode: 'G1', contactNumber: null,
  address: { street: '', barangay: '', city: '', postalCode: '' }, detachment: 'Alpha', lastDuty: '2026-09-30',
  lastDayOff: null, shift: null, reason: 'AWOL', periodCode: null, holdState: 'none', sequence: 1, agingDays: 5,
  priorCount: 0, dueNextSequence: null, dueMissingFields: [], notices: [null, null, null, null], noticeItems: [],
  pendingRbtd: null,
  returnedInfo: {
    needsFollowUp: false, noticeId: null, sequence: null, returnedAt: null, returnedReason: null,
    agingDays: null, tone: 'neutral' as never, resolution: null, resolutionNote: null, remailedAt: null,
    activeRemailId: null, bounces: 0, awaitingOutcome: false, desynced: false,
  },
  linkedIas,
})

describe('RowActionsMenu "File discipline case"', () => {
  const onAction = vi.fn()
  beforeEach(() => onAction.mockClear())

  it('is offered to an admin with Deployment edit, and picking it asks the page to open the one discipline dialog for this row', () => {
    const r = row(null)
    render(<RowActionsMenu row={r} canEdit onAction={onAction} />)
    expect(screen.getByText('File discipline case')).toBeTruthy()
    fireEvent.click(screen.getByText('File discipline case'))
    expect(onAction).toHaveBeenCalledWith('discipline', r, undefined)
  })

  it('is hidden from a view-only admin, who still gets the read items', () => {
    render(<RowActionsMenu row={row(null)} canEdit={false} onAction={onAction} />)
    expect(screen.queryByText('File discipline case')).toBeNull()
    expect(screen.getByText('Copy case link')).toBeTruthy()
  })

  it('keeps "View discipline case" for a view-only admin when one is already filed', () => {
    render(<RowActionsMenu row={row({ id: 'ias1', blotterCaseNo: 'B-1' })} canEdit={false} onAction={onAction} />)
    expect(screen.getByText('View discipline case')).toBeTruthy()
    expect(screen.queryByText('File discipline case')).toBeNull()
  })
})
