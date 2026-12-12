// __tests__/app/dashboard/admin/deployment/guard-movement/guard-movement-config.chip.test.tsx
//
// Phase-1 quick-file restore. Proves the Guard Movement config wraps the
// movement chip (desktop column + mobile card) in a button that calls
// ctx.onChipClick with the correct ModalGuard payload + movement type, and
// stops event propagation (so the click doesn't also toggle row expansion).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react'
import type { MobileFieldsContext } from '@/components/admin/queue-page/types'

// Mock the client-only / heavy leaves the config imports, via the SAME resolved
// module the config's relative `./` import points at (@/ === repo root).
vi.mock('@/components/movements/MovementViewSheet', () => ({
  default: () => <span>view</span>,
}))
// Stub the small presentational cells the config imports — they now live in
// their own modules (Task 4, portal-movements-requests) so the config no
// longer touches the heavy GuardMovementSection.tsx at all; these mocks keep
// the render surface minimal for this chip-focused test.
// (MovementChip now gets its colours from the shared EmployeeStatusPill, so no
// palette re-export is needed here anymore.)
vi.mock('@/components/movements/ReasonCell', () => ({
  ReasonCell: () => <span>reason</span>,
}))
vi.mock('@/components/movements/RolePill', () => ({
  RolePill: () => <span>role</span>,
}))

import {
  guardMovementColumns,
  buildGuardMovementMobileFields,
  type GuardMovementRow,
} from '@/app/dashboard/admin/deployment/guard-movement/guard-movement-config'

// Minimal row — only the fields the movement chip + payload read.
const row: GuardMovementRow = {
  id: 'm1',
  movement_type: 'request_back_to_duty',
  review_status: 'pending' as GuardMovementRow['review_status'],
  guard_id: 'g1',
  guard_name: 'Juan Dela Cruz',
  guard_code: 'EW-001',
  guard_position: 'SG',
  guard_photo_url: null,
  guard_contact_number: null,
  detachment_id: 'det-1',
  detachment_name: 'McDo 1026',
  effective_date: '2026-05-31',
  expected_return: null,
  notes: null,
  reviewer_notes: null,
  created_at: '2026-05-31T00:00:00Z',
  reviewed_at: null,
  updated_at: null,
  supervisor_name: 'Sup',
  reviewer_name: null,
  edited_by_name: null,
  submitted_by_admin: false,
  reviewer_is_admin: false,
  edited_by_is_admin: false,
  applied_to_status: null,
  duplicate_of: null,
  training_warning: null,
  recalled_replacement_name: null,
  attachment_count: 0,
  photo_urls: [],
  ao_control_no: null,
  ao_report_time: null,
  ao_shift: null,
  ao_sic_id: null,
  ao_sounded_off: null,
  ao_sounded_off_at: null,
  cancelled_at: null,
  cancelled_by: null,
  cancel_reason: null,
  prior_status: null,
  prior_detachment_id: null,
  prior_detachment_name: null,
  withdrawn_at: null,
  withdrawn_by: null,
  rbtd_is_discipline_case: null,
  rbtd_violation_count: null,
  withdrawn_reason: null,
  resulting_movement_id: null,
  returns_from_movement_id: null,
  rbtd_leave_type: null,
  rbtd_leave_start: null,
  rbtd_recommendation: null,
  rbtd_proof: null,
  guard_already_on_duty: false,
}

const EXPECTED_GUARD = {
  id: 'g1',
  full_name: 'Juan Dela Cruz',
  guard_code: 'EW-001',
  guard_position: 'SG',
  detachment_id: 'det-1',
}

beforeEach(() => cleanup())

describe('guard-movement-config — movement chip quick-file wiring', () => {
  it('desktop movement chip calls onChipClick with the ModalGuard payload + type', () => {
    const onChipClick = vi.fn()
    const ctx: MobileFieldsContext<GuardMovementRow> = { onChipClick }
    const movementCol = guardMovementColumns.find((c) => c.id === 'movement')!
    render(<table><tbody><tr><td>{movementCol.render(row, 0, ctx)}</td></tr></tbody></table>)
    fireEvent.click(screen.getByRole('button', { name: /request back to duty|rbtd/i }))
    expect(onChipClick).toHaveBeenCalledWith(EXPECTED_GUARD, 'request_back_to_duty')
  })

  it('desktop chip button stops propagation (does not bubble to the row)', () => {
    const onChipClick = vi.fn()
    const rowClick = vi.fn()
    const ctx: MobileFieldsContext<GuardMovementRow> = { onChipClick }
    const movementCol = guardMovementColumns.find((c) => c.id === 'movement')!
    const { container } = render(
      <table><tbody><tr onClick={rowClick}><td>{movementCol.render(row, 0, ctx)}</td></tr></tbody></table>,
    )
    fireEvent.click(within(container).getByRole('button', { name: /request back to duty|rbtd/i }))
    expect(onChipClick).toHaveBeenCalledTimes(1)
    expect(rowClick).not.toHaveBeenCalled()
  })

  // The phone card's chip is plain text now (every control on the face is a 44 px one, and the face stays under 200 px); the desktop chip
  // above stays the quick-file trigger. Catches: the face showing a stale or client-clock day count, or two competing status chips.
  it('mobile card face: name, the movement chip, ONE status chip by precedence, ONE fact line counted from the server date', () => {
    const face = buildGuardMovementMobileFields({ today: '2026-06-04', canEdit: true, isSuperAdmin: false, canActOnAutoFiledResignation: false })
    const waiting = { ...row, rbtd_leave_type: 'on_sick_leave', guard_already_on_duty: true, rbtd_is_discipline_case: true, rbtd_violation_count: 2 }
    const { container } = render(<div>{face.primary(waiting)}</div>)
    expect(screen.getByRole('link', { name: 'Juan Dela Cruz' })).toBeInTheDocument()
    expect(screen.queryByRole('button')).toBeNull()
    // Discipline case beats Already on duty: only one of the two shows
    expect(screen.getByText(/Discipline Case/)).toBeInTheDocument()
    expect(screen.queryByText('Already on duty')).toBeNull()
    expect(container.textContent).toContain('Was Sick Leave · filed by Supervisor · 4 days waiting')
    cleanup()
    render(<div>{face.primary({ ...waiting, rbtd_is_discipline_case: false, rbtd_leave_type: null, submitted_by_admin: true })}</div>)
    expect(screen.getByText('Already on duty')).toBeInTheDocument()
    expect(screen.getByText(/Was not recorded · filed by Deployment · 4 days waiting/)).toBeInTheDocument()
  })
})
